"use strict";

const assert = require("assert");
const { on } = require("node:events");
const { afterEach, beforeEach, describe, it } = require("node:test");
const helper = require("node-red-node-test-helper");
const Redis = require("ioredis");
const redisNode = require("../redis.js");
const { commandNode, expectError, helperNode, invoke, load } = require("./helpers/topology");
const {
  hadStatus,
  waitForBlockedCommand,
  waitForNodeProp,
  waitForSubscription,
} = require("./helpers/wait");
const {
  clusterProneFlow,
  runClusterProneCrossSlotFailures,
  runClusterProneSuccessCases,
} = require("./helpers/cluster-prone");

helper.init(require.resolve("node-red"));

// Reused verbatim for the Valkey cluster deployment (valkey-cluster-auth) — same bootstrap,
// same ACL syntax, same ioredis.Cluster() client; only the underlying engine differs.
const CLUSTER_DEPLOYMENTS = new Set(["cluster-auth", "valkey-cluster-auth"]);
const describeCluster = CLUSTER_DEPLOYMENTS.has(process.env.REDIS_DEPLOYMENT)
  ? describe
  : describe.skip;

function auth() {
  return {
    username: process.env.REDIS_USERNAME,
    password: process.env.REDIS_PASSWORD,
  };
}

function clusterNodes() {
  return (process.env.REDIS_CLUSTER_NODES || "127.0.0.1:7000,127.0.0.1:7001")
    .split(",")
    .map((item) => {
      const [host, port] = item.split(":");
      return Object.assign({ host, port: Number(port) }, auth());
    });
}

function clusterConfigNode() {
  return {
    id: "config1",
    type: "redis-config",
    name: "ClusterAuth",
    options: JSON.stringify(clusterNodes()),
    optionsType: "json",
    cluster: true,
  };
}

function directCluster() {
  return new Redis.Cluster(clusterNodes(), {
    redisOptions: Object.assign(
      {
        connectTimeout: 1000,
        maxRetriesPerRequest: 1,
      },
      auth()
    ),
    slotsRefreshTimeout: 2000,
  });
}

async function cleanupClusterKeys() {
  const client = directCluster();
  try {
    await client.ping();
    const masters = client.nodes("master");
    for (const node of masters) {
      const keys = await node.keys("test:cluster:*");
      if (keys.length > 0) {
        await Promise.all(keys.map((key) => node.del(key)));
      }
    }
  } finally {
    client.disconnect();
  }
}

function commandFlow(defs) {
  const flow = [clusterConfigNode()];
  defs.forEach((def) => {
    flow.push(commandNode(def.id, def.command));
    flow.push(helperNode(def.id));
  });
  return flow;
}

async function loadScriptOnCluster(script) {
  const client = directCluster();
  try {
    await client.ping();
    const shas = await Promise.all(
      client.nodes("master").map((node) => node.script("load", script))
    );
    return shas[0];
  } finally {
    client.disconnect();
  }
}

async function runDirectClusterTransaction() {
  const client = directCluster();
  const txA = "test:cluster:{prone}:tx-a";
  const txB = "test:cluster:{prone}:tx-b";
  try {
    await client.watch(txA, txB);
    const res = await client.multi().set(txA, "direct-tx").get(txA).exec();
    res.should.be.an.Array();
    res[0][1].should.equal("OK");
    res[1][1].should.equal("direct-tx");
  } finally {
    client.disconnect();
  }
}

describeCluster("Redis Cluster auth deployment", () => {
  it(
    "redis-config's connection test reaches the cluster through its startup nodes",
    { timeout: 15000 },
    async function () {
      await helper.load(redisNode, [clusterConfigNode()]);
      const res = await helper
        .request()
        .post("/redis-config/test")
        .send({
          id: "config1",
          cluster: true,
          optionsType: "json",
          options: JSON.stringify(clusterNodes()),
        })
        .expect(200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.response, "PONG");
      assert.ok(res.body.durationMs < 11000);
    }
  );

  beforeEach((t, done) => {
    helper.startServer(done);
  });

  afterEach((t, done) => {
    helper
      .unload()
      .then(cleanupClusterKeys)
      .then(() => helper.stopServer(done))
      .catch(done);
  });

  it(
    "runs Redis 7.2-compatible command coverage through redis-command",
    { timeout: 20000 },
    async () => {
      await load(
        helper,
        redisNode,
        commandFlow([
          { id: "ping", command: "PING" },
          { id: "acl", command: "ACL" },
          { id: "set", command: "SET" },
          { id: "get", command: "GET" },
          { id: "del", command: "DEL" },
          { id: "exists", command: "EXISTS" },
          { id: "hset", command: "HSET" },
          { id: "hgetall", command: "HGETALL" },
          { id: "xadd", command: "XADD" },
          { id: "xread", command: "XREAD" },
          { id: "mset", command: "MSET" },
          { id: "mget", command: "MGET" },
        ])
      );

      const stringKey = "test:cluster:{basic}:string";
      const otherKey = "test:cluster:{basic}:other";
      const hashKey = "test:cluster:{basic}:hash";
      const streamKey = "test:cluster:{basic}:stream";

      (await invoke(helper, "ping")).should.equal("PONG");
      (await invoke(helper, "acl", { payload: ["WHOAMI"] })).should.equal(
        process.env.REDIS_USERNAME
      );
      (await invoke(helper, "set", { topic: stringKey, payload: "value" })).should.equal("OK");
      (await invoke(helper, "get", { topic: stringKey })).should.equal("value");
      (await invoke(helper, "exists", { payload: [stringKey, otherKey] })).should.equal(1);

      (
        await invoke(helper, "hset", {
          topic: hashKey,
          payload: ["field1", "value1", "field2", "value2"],
        })
      ).should.equal(2);
      const hash = await invoke(helper, "hgetall", { topic: hashKey });
      hash.should.containEql("field1");
      hash.should.containEql("value1");

      const streamId = await invoke(helper, "xadd", {
        topic: streamKey,
        payload: ["*", "field", "value"],
      });
      streamId.should.be.a.String();
      const streamRead = await invoke(helper, "xread", {
        payload: ["COUNT", "1", "STREAMS", streamKey, "0-0"],
      });
      streamRead.should.be.an.Array();
      streamRead.length.should.equal(1);

      (
        await invoke(helper, "mset", {
          payload: ["test:cluster:{multi}:one", "1", "test:cluster:{multi}:two", "2"],
        })
      ).should.equal("OK");
      (
        await invoke(helper, "mget", {
          payload: ["test:cluster:{multi}:one", "test:cluster:{multi}:two"],
        })
      ).should.eql(["1", "2"]);

      (
        await invoke(helper, "del", {
          payload: [stringKey, otherKey, hashKey, streamKey],
        })
      ).should.be.a.Number();
    }
  );

  it("fails cross-slot multi-key commands deliberately", { timeout: 20000 }, async () => {
    await load(helper, redisNode, commandFlow([{ id: "mset", command: "MSET" }]));

    const err = await expectError(helper, "mset", {
      payload: ["test:cluster:{slot-a}:one", "1", "test:cluster:{slot-b}:two", "2"],
    });
    err.message.should.match(/CROSSSLOT|same slot/i);
  });

  it("runs Redis 7.2 cluster-prone commands with same-slot keys", { timeout: 20000 }, async () => {
    const script =
      "redis.call('SET', KEYS[1], ARGV[1]); redis.call('SET', KEYS[2], ARGV[1]); return {redis.call('GET', KEYS[1]), redis.call('GET', KEYS[2])}";
    const scriptSha = await loadScriptOnCluster(script);
    await load(helper, redisNode, clusterProneFlow(clusterConfigNode()));

    await runClusterProneSuccessCases(helper, {
      prefix: "test:cluster",
      scriptSha,
      nodeTransaction: false,
      selectSupported: false,
    });
    await runDirectClusterTransaction();
  });

  it(
    "rejects Redis 7.2 cluster-prone commands with cross-slot keys",
    { timeout: 20000 },
    async () => {
      const script = "return {KEYS[1], KEYS[2]}";
      const scriptSha = await loadScriptOnCluster(script);
      await load(helper, redisNode, clusterProneFlow(clusterConfigNode()));

      await runClusterProneCrossSlotFailures(helper, {
        prefix: "test:cluster",
        scriptSha,
      });
    }
  );

  // SUNIONCARD/SDIFFCARD are Redis 8.10-only (this describe block's cluster-prone matrix
  // above is deliberately kept at the Redis 7.2-compatible command surface), so they get
  // their own same-slot/cross-slot coverage here, gated on this cluster actually having them
  // — this spec also runs against the Valkey cluster deployment, which does not.
  it(
    "runs Redis 8.10 SUNIONCARD/SDIFFCARD with same-slot keys and rejects them cross-slot",
    { timeout: 20000 },
    async (t) => {
      const probe = directCluster();
      let supported;
      try {
        supported = (await probe.call("COMMAND", "INFO", "SUNIONCARD"))[0] !== null;
      } finally {
        probe.disconnect();
      }
      if (!supported) {
        t.skip();
        return;
      }

      await load(
        helper,
        redisNode,
        commandFlow([
          { id: "sadd", command: "SADD" },
          { id: "sunioncard", command: "SUNIONCARD" },
          { id: "sdiffcard", command: "SDIFFCARD" },
        ])
      );

      const setA = "test:cluster:{8-10}:set-a";
      const setB = "test:cluster:{8-10}:set-b";
      await invoke(helper, "sadd", { topic: setA, payload: ["a", "b", "c"] });
      await invoke(helper, "sadd", { topic: setB, payload: ["b", "c", "d"] });

      (await invoke(helper, "sunioncard", { payload: ["2", setA, setB] })).should.equal(4);
      (
        await invoke(helper, "sunioncard", { payload: ["2", setA, setB, "LIMIT", "2"] })
      ).should.equal(2);
      (await invoke(helper, "sdiffcard", { payload: ["2", setA, setB] })).should.equal(1);

      const crossA = "test:cluster:{slot-a}:set-a";
      const crossB = "test:cluster:{slot-b}:set-b";
      const direct = directCluster();
      try {
        for (const [id, command] of [
          ["sunioncard", "SUNIONCARD"],
          ["sdiffcard", "SDIFFCARD"],
        ]) {
          const surfaced = await expectError(helper, id, { payload: ["2", crossA, crossB] });
          let serverError;
          try {
            await direct.call(command, "2", crossA, crossB);
          } catch (err) {
            serverError = err;
          }
          (serverError instanceof Error).should.equal(true);
          surfaced.message.should.equal(serverError.message);
        }
      } finally {
        direct.disconnect();
      }
    }
  );

  // Redis 8.10 fixed FT.SEARCH ... LIMIT returning too many results in cluster mode over
  // RESP3 (the protocol this package negotiates by default since the ioredis v6 upgrade).
  // This guards that fix at this package's own protocol boundary: FT.CREATE fans an index
  // out to every shard automatically, so data spread across both masters' slots still needs
  // its coordinator-merged reply capped at exactly LIMIT, not once per shard.
  it(
    "keeps FT.SEARCH's LIMIT count accurate over RESP3 across cluster shards (Redis 8.10 fix)",
    { timeout: 20000 },
    async (t) => {
      const probe = directCluster();
      let supported;
      try {
        supported = (await probe.call("COMMAND", "INFO", "FT.ALIASLIST"))[0] !== null;
      } finally {
        probe.disconnect();
      }
      if (!supported) {
        t.skip();
        return;
      }

      await load(
        helper,
        redisNode,
        commandFlow([
          { id: "ftcreate", command: "FT.CREATE" },
          { id: "hset", command: "HSET" },
          { id: "ftsearch", command: "FT.SEARCH" },
          { id: "ftdrop", command: "FT.DROPINDEX" },
        ])
      );

      const indexName = "test:cluster:ftlimitidx";
      const prefix = "test:cluster:ftdoc:";
      await invoke(helper, "ftcreate", {
        payload: [indexName, "ON", "HASH", "PREFIX", "1", prefix, "SCHEMA", "title", "TEXT"],
      });
      try {
        for (let i = 0; i < 12; i++) {
          await invoke(helper, "hset", {
            topic: `${prefix}${i}`,
            payload: ["title", "hello world"],
          });
        }

        const result = await invoke(helper, "ftsearch", {
          payload: [indexName, "hello", "LIMIT", "0", "5"],
        });
        // Every RESP3 map in the reply is flattened to [key, value, key, value, ...] by
        // ioredis's default legacy reply mapping (FT.SEARCH has no dedicated transformer).
        const totalResults = result[result.indexOf("total_results") + 1];
        const results = result[result.indexOf("results") + 1];
        totalResults.should.equal(12);
        results.length.should.equal(5);
      } finally {
        await invoke(helper, "ftdrop", { payload: [indexName] });
      }
    }
  );

  it("supports pub/sub and blocking list input nodes", { timeout: 20000 }, async () => {
    const channel = "test:cluster:pubsub";
    const listKey = "test:cluster:{blocking}:list";
    const flow = [
      clusterConfigNode(),
      {
        id: "sub",
        type: "redis-in",
        server: "config1",
        command: "subscribe",
        topic: channel,
        obj: false,
        timeout: 0,
        groupname: "",
        consumername: "",
        wires: [["sub-helper"]],
      },
      { id: "sub-helper", type: "helper" },
      {
        id: "pop",
        type: "redis-in",
        server: "config1",
        command: "blpop",
        topic: listKey,
        obj: false,
        timeout: 2,
        groupname: "",
        consumername: "",
        wires: [["pop-helper"]],
      },
      { id: "pop-helper", type: "helper" },
      {
        id: "pub-out",
        type: "redis-out",
        server: "config1",
        command: "publish",
        topic: channel,
        obj: false,
        wires: [],
      },
    ];

    await load(helper, redisNode, flow);

    const subMessage = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("pub/sub timed out")), 7000);
      helper.getNode("sub-helper").once("input", (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    const pubsubClient = directCluster();
    try {
      await waitForSubscription(pubsubClient, channel);
    } finally {
      pubsubClient.disconnect();
    }
    helper.getNode("pub-out").receive({ payload: "hello" });
    const received = await subMessage;
    received.topic.should.equal(channel);
    received.payload.should.equal("hello");

    const popMessage = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("blpop timed out")), 7000);
      helper.getNode("pop-helper").once("input", (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    const cluster = directCluster();
    await waitForBlockedCommand(cluster, "blpop");
    await cluster.rpush(listKey, "queued");
    cluster.disconnect();
    const popped = await popMessage;
    popped.topic.should.equal(listKey);
    popped.payload.should.equal("queued");
  });

  it(
    "runs same-slot Lua scripts and falls back after SCRIPT FLUSH",
    { timeout: 20000 },
    async () => {
      const unstoredFunc = [
        "redis.call('SET', KEYS[1], ARGV[1])",
        "redis.call('INCRBY', KEYS[2], ARGV[2])",
        "redis.call('ZADD', KEYS[3], ARGV[3], ARGV[4])",
        "return {redis.call('GET', KEYS[1]), redis.call('GET', KEYS[2]), redis.call('ZRANGE', KEYS[3], 0, -1)[1]}",
      ].join("\n");
      const storedFunc = "return redis.call('INCR', KEYS[1])";
      const flow = [
        clusterConfigNode(),
        {
          id: "lua-node",
          type: "redis-lua-script",
          server: "config1",
          name: "cluster-lua",
          keyval: 3,
          func: unstoredFunc,
          stored: false,
          block: false,
          wires: [["lua-helper"]],
        },
        helperNode("lua"),
        {
          id: "stored-node",
          type: "redis-lua-script",
          server: "config1",
          name: "cluster-stored-lua",
          keyval: 1,
          func: storedFunc,
          stored: true,
          block: false,
          wires: [["stored-helper"]],
        },
        helperNode("stored"),
      ];

      await load(helper, redisNode, flow);

      const result = await invoke(helper, "lua", {
        payload: [
          "test:cluster:{lua}:value",
          "test:cluster:{lua}:counter",
          "test:cluster:{lua}:zset",
          "payload",
          "2",
          "10",
          "member",
        ],
      });
      result.should.eql(["payload", "2", "member"]);

      const storedNode = helper.getNode("stored-node");
      await waitForNodeProp(storedNode, "sha1");
      (
        await invoke(helper, "stored", {
          payload: ["test:cluster:{lua}:stored-counter"],
        })
      ).should.equal(1);

      const cluster = directCluster();
      try {
        await Promise.all(cluster.nodes("master").map((node) => node.script("flush")));
      } finally {
        cluster.disconnect();
      }

      (
        await invoke(helper, "stored", {
          payload: ["test:cluster:{lua}:stored-counter"],
        })
      ).should.equal(2);
    }
  );

  it(
    "runs same-slot FCALL and read-only EVAL through the function/RO models",
    { timeout: 20000 },
    async () => {
      const lib = [
        "#!lua name=clusterlib",
        "redis.register_function('clusterfn', function(keys, args) redis.call('SET', keys[1], args[1]); return redis.call('GET', keys[1]) end)",
      ].join("\n");
      const flow = [
        clusterConfigNode(),
        {
          id: "fn-node",
          type: "redis-lua-script",
          server: "config1",
          name: "cluster-fn",
          mode: "function",
          readonly: false,
          keyval: 1,
          func: lib,
          fname: "clusterfn",
          block: false,
          wires: [["fn-helper"]],
        },
        helperNode("fn"),
        {
          id: "ro-node",
          type: "redis-lua-script",
          server: "config1",
          name: "cluster-ro",
          mode: "script",
          readonly: true,
          stored: false,
          keyval: 1,
          func: "return redis.call('GET', KEYS[1])",
          block: false,
          wires: [["ro-helper"]],
        },
        helperNode("ro"),
      ];

      await load(helper, redisNode, flow);

      const fnNode = helper.getNode("fn-node");
      await waitForNodeProp(fnNode, "libname");
      (await invoke(helper, "fn", { payload: ["test:cluster:{lua}:fn", "fn-value"] })).should.equal(
        "fn-value"
      );

      // FUNCTION LOAD reached every primary, so an FCALL routed to any shard resolves.
      const check = directCluster();
      try {
        await check.ping();
        for (const master of check.nodes("master")) {
          const libs = await master.function("list", "libraryname", "clusterlib");
          assert.strictEqual(libs.length, 1, "library on " + master.options.port);
        }
      } finally {
        check.disconnect();
      }

      const cluster = directCluster();
      try {
        await cluster.set("test:cluster:{lua}:ro", "ro-value");
      } finally {
        cluster.disconnect();
      }
      (await invoke(helper, "ro", { payload: ["test:cluster:{lua}:ro"] })).should.equal("ro-value");
    }
  );

  it(
    "runs block-mode (dedicated connection) Script and Function on the cluster",
    { timeout: 20000 },
    async () => {
      // Execution-level coverage only: the server-side dedicated-connection proof
      // (CLIENT LIST counting by connectionName) lives in scripting_commands_spec
      // and the sentinel spec — the cluster config path cannot carry an ioredis
      // connectionName, and the block/shared connection keying in RedisLua is
      // topology-independent.
      const lib = [
        "#!lua name=blockclusterlib",
        "redis.register_function('blockclusterfn', function(keys, args) redis.call('SET', keys[1], args[1]); return redis.call('GET', keys[1]) end)",
      ].join("\n");
      const flow = [
        clusterConfigNode(),
        {
          id: "blk-script-node",
          type: "redis-lua-script",
          server: "config1",
          name: "cluster-block-script",
          mode: "script",
          readonly: false,
          stored: false,
          keyval: 1,
          func: "redis.call('SET', KEYS[1], ARGV[1]); return redis.call('GET', KEYS[1])",
          block: true,
          wires: [["blk-script-helper"]],
        },
        helperNode("blk-script"),
        {
          id: "blk-fn-node",
          type: "redis-lua-script",
          server: "config1",
          name: "cluster-block-fn",
          mode: "function",
          readonly: false,
          keyval: 1,
          func: lib,
          fname: "blockclusterfn",
          block: true,
          wires: [["blk-fn-helper"]],
        },
        helperNode("blk-fn"),
      ];

      await load(helper, redisNode, flow);

      (
        await invoke(helper, "blk-script", { payload: ["test:cluster:{lua}:blk", "s-value"] })
      ).should.equal("s-value");

      const fnNode = helper.getNode("blk-fn-node");
      await waitForNodeProp(fnNode, "libname");
      (
        await invoke(helper, "blk-fn", { payload: ["test:cluster:{lua}:blkfn", "f-value"] })
      ).should.equal("f-value");
    }
  );

  it(
    "fails the library load at once when one primary rejects and another stalls",
    { timeout: 20000 },
    async () => {
      const user = process.env.REDIS_USERNAME;
      const admin = directCluster();
      await admin.ping();
      const [rejecting, stalling] = admin.nodes("master");
      // FUNCTION LOAD is node-local: deny it on one primary, and pause writes on the other.
      await rejecting.call("ACL", "SETUSER", user, "-function|load");
      await stalling.call("CLIENT", "PAUSE", "10000", "WRITE");
      try {
        const lib = [
          "#!lua name=failfastlib",
          "redis.register_function('failfastfn', function(keys, args) return 1 end)",
        ].join("\n");
        const flow = [
          clusterConfigNode(),
          {
            id: "ff-node",
            type: "redis-lua-script",
            server: "config1",
            name: "cluster-failfast",
            mode: "function",
            readonly: false,
            keyval: 0,
            func: lib,
            fname: "failfastfn",
            block: false,
            wires: [],
          },
        ];
        const started = Date.now();
        await load(helper, redisNode, flow);
        const node = helper.getNode("ff-node");
        const loaded = (s) => s && s.text === "library not loaded";
        if (!hadStatus(node, loaded)) {
          for await (const [status] of on(node, "call:status", {
            signal: AbortSignal.timeout(5000),
          })) {
            if (loaded(status.args[0])) {
              break;
            }
          }
        }
        // The stalled primary would hold the load for 10 s; the rejection ends it first.
        assert.ok(Date.now() - started < 5000, "load failed before the stalled primary answered");
      } finally {
        await stalling.call("CLIENT", "UNPAUSE");
        await rejecting.call("ACL", "SETUSER", user, "+function|load");
        admin.disconnect();
      }
    }
  );
});
