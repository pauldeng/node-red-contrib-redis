"use strict";

// redis-config, redis-command, redis-in/out and redis-lua-script against a Redis (or Valkey)
// Cluster, on the real Node-RED harness. Runs only for the cluster deployments. The routing
// classes (single key, multi-key, cross-slot, streams, blocking, Lua) come from
// helpers/cluster-prone.js; everything is observed through the admin API, /comms and direct
// cluster clients.
const { describe, it, before, after } = require("node:test");
const { EventEmitter, on } = require("node:events");
const assert = require("node:assert/strict");
const Redis = require("ioredis");
const { authCases, crossSlotCases, routingClasses } = require("./helpers/cluster-prone");
const { debug, flow } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");
const {
  caseFlow,
  runBatch,
  runOne,
  runPubsubBlocking,
  runSequence,
  statusOf,
} = require("./helpers/topology");

// The same spec runs against the Valkey cluster deployment (valkey-cluster-auth): same
// bootstrap, same ACL syntax, same ioredis.Cluster() client.
const describeCluster = ["cluster-auth", "valkey-cluster-auth"].includes(
  process.env.REDIS_DEPLOYMENT
)
  ? describe
  : describe.skip;

const P = "test:t4:cluster:";
const T = { timeout: 60_000 };
const user = process.env.REDIS_USERNAME;

const auth = () => ({ username: user, password: process.env.REDIS_PASSWORD });

function clusterNodes() {
  return (process.env.REDIS_CLUSTER_NODES || "127.0.0.1:7000,127.0.0.1:7001")
    .split(",")
    .map((item) => {
      const [host, port] = item.split(":");
      return { host, port: Number(port), ...auth() };
    });
}

const config = () => ({
  id: "config1",
  type: "redis-config",
  name: "ClusterAuth",
  options: JSON.stringify(clusterNodes()),
  optionsType: "json",
  cluster: true,
});

const directCluster = () =>
  new Redis.Cluster(clusterNodes(), {
    redisOptions: { connectTimeout: 1000, maxRetriesPerRequest: 1, ...auth() },
    slotsRefreshTimeout: 2000,
  });

const luaNode = (fields) => ({ type: "redis-lua-script", block: false, keyval: 1, ...fields });
const lib = (name, fn) =>
  `#!lua name=${name}\nredis.register_function('${fn}', function(keys, args) redis.call('SET', keys[1], args[1]); return redis.call('GET', keys[1]) end)`;

describeCluster("Redis Cluster auth deployment", () => {
  let nr;
  let cluster;
  let classes;

  const cleanup = async () => {
    for (const node of cluster.nodes("master")) {
      const keys = await node.keys(`${P}*`);
      for (const key of keys) {
        await node.del(key);
      }
    }
  };

  const ENV_NAME = "T4_CLUSTER_ENV_OPTS";

  before(async () => {
    // the Node-RED child inherits the environment: set the variable before it starts
    process.env[ENV_NAME] = JSON.stringify(clusterNodes());
    nr = await startNodeRed();
    try {
      cluster = directCluster();
      await cluster.ping();
      await cleanup();
      // EVALSHA needs the script on every primary
      const script =
        "redis.call('SET', KEYS[1], ARGV[1]); redis.call('SET', KEYS[2], ARGV[1]); return {redis.call('GET', KEYS[1]), redis.call('GET', KEYS[2])}";
      let scriptSha;
      for (const node of cluster.nodes("master")) {
        scriptSha = await node.script("load", script);
      }
      classes = routingClasses(P, { scriptSha });
      await nr.deploy(
        caseFlow(config(), [
          ...authCases(user),
          ...Object.values(classes).flat(),
          ...crossSlotCases(P),
        ])
      );
    } catch (err) {
      cluster?.disconnect();
      await nr.stop();
      throw err;
    }
  });

  after(async () => {
    delete process.env[ENV_NAME];
    try {
      if (cluster) {
        await cleanup();
      }
    } finally {
      cluster?.disconnect();
      await nr.stop();
    }
  });

  it(
    "redis-config's connection test reaches the cluster through its startup nodes",
    T,
    async () => {
      const res = await nr.api("POST", "/redis-config/test", {
        id: "config1",
        cluster: true,
        optionsType: "json",
        options: JSON.stringify(clusterNodes()),
      });
      assert.equal(res.success, true);
      assert.equal(res.response, "PONG");
      assert.ok(res.durationMs < 11_000);
    }
  );

  // Regression: an env variable that holds the startup-node array builds a cluster client even
  // though the config's cluster flag is false.
  it(
    "redis-config's connection test builds a cluster client from an env startup-node array",
    T,
    async () => {
      const res = await nr.api("POST", "/redis-config/test", {
        id: "config1",
        cluster: false,
        optionsType: "env",
        options: ENV_NAME,
      });
      assert.equal(res.success, true, JSON.stringify(res));
      assert.equal(res.response, "PONG");
    }
  );

  it("redis-command runs on the authenticated cluster connection", T, async () => {
    await runBatch(nr, authCases(user));
  });

  for (const name of Object.keys(routingClasses(P))) {
    it(`routes ${name} by key`, T, async () => {
      await runSequence(nr, classes[name]);
    });
  }

  it("a multi-key command across slots surfaces CROSSSLOT to a Catch node", T, async () => {
    await runSequence(nr, crossSlotCases(P));
  });

  // SUNIONCARD/SDIFFCARD are Redis 8.10-only; this spec also runs against Valkey, which lacks
  // them, so the case probes the cluster first.
  it("Redis 8.10 SUNIONCARD/SDIFFCARD run in one slot and fail across slots", T, async (t) => {
    const supported = (await cluster.call("COMMAND", "INFO", "SUNIONCARD"))[0] !== null;
    if (!supported) {
      t.skip();
      return;
    }
    const a = `${P}{8-10}:set-a`;
    const b = `${P}{8-10}:set-b`;
    const crossA = `${P}{slot-a}:set-a`;
    const crossB = `${P}{slot-b}:set-b`;
    await cluster.sadd(a, "a", "b", "c");
    await cluster.sadd(b, "b", "c", "d");
    const cross = (id, command) => ({ id, command, payload: ["2", crossA, crossB], error: /./ });
    const cases = [
      {
        id: "union",
        command: "SUNIONCARD",
        payload: ["2", a, b],
        check: "assert.equal(msg.payload, 4);",
      },
      {
        id: "union-limit",
        command: "SUNIONCARD",
        payload: ["2", a, b, "LIMIT", "2"],
        check: "assert.equal(msg.payload, 2);",
      },
      {
        id: "diff",
        command: "SDIFFCARD",
        payload: ["2", a, b],
        check: "assert.equal(msg.payload, 1);",
      },
      cross("cross-union", "SUNIONCARD"),
      cross("cross-diff", "SDIFFCARD"),
    ];
    await nr.deploy(caseFlow(config(), cases));
    await runBatch(nr, cases);
    for (const [id, command] of [
      ["cross-union", "SUNIONCARD"],
      ["cross-diff", "SDIFFCARD"],
    ]) {
      let serverError;
      try {
        await cluster.call(command, "2", crossA, crossB);
      } catch (err) {
        serverError = err;
      }
      assert.ok(serverError instanceof Error);
      const surfaced = await runOne(
        nr,
        cases.find((c) => c.id === id)
      );
      // Node-RED's Catch node reports an Error as its toString()
      assert.equal(surfaced.error.message, String(serverError));
    }
  });

  // Redis 8.10 fixed FT.SEARCH ... LIMIT returning too many results in cluster mode over RESP3,
  // the protocol this package negotiates. The index fans out to every shard, so the coordinator
  // merge must still return exactly LIMIT results.
  it(
    "keeps FT.SEARCH's LIMIT count accurate over RESP3 across shards (Redis 8.10 fix)",
    T,
    async (t) => {
      const supported = (await cluster.call("COMMAND", "INFO", "FT.ALIASLIST"))[0] !== null;
      if (!supported) {
        t.skip();
        return;
      }
      const index = `${P}ftlimitidx`;
      await cluster.call(
        "FT.CREATE",
        index,
        "ON",
        "HASH",
        "PREFIX",
        "1",
        `${P}ftdoc:`,
        "SCHEMA",
        "title",
        "TEXT"
      );
      try {
        for (let i = 0; i < 12; i++) {
          await cluster.hset(`${P}ftdoc:${i}`, "title", "hello world");
        }
        // ioredis's legacy reply mapping flattens every RESP3 map to [key, value, ...].
        const search = {
          id: "ftsearch",
          command: "FT.SEARCH",
          payload: [index, "hello", "LIMIT", "0", "5"],
          check: `assert.equal(msg.payload[msg.payload.indexOf("total_results") + 1], 12);
assert.equal(msg.payload[msg.payload.indexOf("results") + 1].length, 5);`,
        };
        await nr.deploy(caseFlow(config(), [search]));
        await runSequence(nr, [search]);
      } finally {
        await cluster.call("FT.DROPINDEX", index);
      }
    }
  );

  it("redis-in subscribes and runs a blocking list read on the cluster", T, async () => {
    const channel = `${P}pubsub`;
    const listKey = `${P}{blocking}:list`;
    await runPubsubBlocking(nr, config(), {
      channel,
      listKey,
      push: () => cluster.rpush(listKey, "queued"),
    });
  });

  it("redis-in batch drain sends the follow-up pop to the key's slot", T, async () => {
    // keyPrefix cannot be set here: a cluster redis-config takes only startup nodes.
    const rows = [
      ["blpop", (k, i) => cluster.rpush(k, String(i)), (n) => ({ payload: String(n) })],
      [
        "bzpopmin",
        (k, i) => cluster.zadd(k, i, String(i)),
        (n) => ({ payload: { member: String(n), score: n } }),
      ],
    ];
    // MONITOR on every primary: the counted pop must reach the primary that owns the key
    const seen = [];
    const bus = new EventEmitter();
    const monitors = [];
    for (const master of cluster.nodes("master")) {
      const monitor = await master.duplicate().monitor();
      monitors.push(monitor);
      monitor.on("monitor", (time, args) => {
        seen.push(args.map(String));
        bus.emit("record");
      });
    }
    const nodes = [];
    for (const [command, add, shape] of rows) {
      const key = `${P}{drain}:${command}`;
      await cluster.del(key);
      for (let i = 0; i < 5; i++) {
        await add(key, i);
      }
      const want = Array.from({ length: 5 }, (_, n) => ({ topic: key, ...shape(n) }));
      nodes.push(
        {
          id: `d-${command}`,
          type: "redis-in",
          server: "config1",
          command,
          topic: key,
          obj: false,
          timeout: 0,
          drain: "batch",
          batchsize: 3,
          groupname: "",
          consumername: "",
          wires: [[`chk-${command}`]],
        },
        {
          id: `chk-${command}`,
          type: "function",
          outputs: 1,
          libs: [],
          func: `const want = ${JSON.stringify(want)};
const n = context.get("n") || 0;
const got = { topic: msg.topic, payload: msg.payload };
if (JSON.stringify(got) !== JSON.stringify(want[n])) {
  return { payload: { ok: false, detail: "#" + n + " got " + JSON.stringify(got) } };
}
context.set("n", n + 1);
return n === 4 ? { payload: { ok: true } } : null;`,
          wires: [[`out-${command}`]],
        },
        debug(`out-${command}`)
      );
    }
    try {
      await nr.deploy([config(), ...flow(nodes)]);
      for (const [command] of rows) {
        const hit = await nr.waitFor("debug", (d) => d.id === `out-${command}`);
        assert.deepEqual(hit.data.msg.payload, { ok: true }, command);
      }
      // 5 items, batch 3: two counted follow-ups with count 2 (it takes 2, then the last 1)
      const live = on(bus, "record", { signal: AbortSignal.timeout(15_000) });
      try {
        const followUps = (name, key) =>
          seen.filter((args) => args[0] === name && args[1] === key && args[2] === "2");
        for (const [name, command] of [
          ["lpop", "blpop"],
          ["zpopmin", "bzpopmin"],
        ]) {
          const key = `${P}{drain}:${command}`;
          while (followUps(name, key).length < 2) {
            await live.next();
          }
          assert.equal(followUps(name, key).length, 2, `${command}: counted ${name} calls`);
        }
      } finally {
        await live.return();
      }
    } finally {
      for (const monitor of monitors) {
        monitor.disconnect();
      }
    }
  });

  it(
    "redis-lua-script runs scripts, functions and block mode, and recovers from SCRIPT FLUSH",
    T,
    async () => {
      const k = (name) => `${P}{lua}:${name}`;
      const cases = [
        {
          id: "unstored",
          node: luaNode({
            keyval: 3,
            stored: false,
            func: [
              "redis.call('SET', KEYS[1], ARGV[1])",
              "redis.call('INCRBY', KEYS[2], ARGV[2])",
              "redis.call('ZADD', KEYS[3], ARGV[3], ARGV[4])",
              "return {redis.call('GET', KEYS[1]), redis.call('GET', KEYS[2]), redis.call('ZRANGE', KEYS[3], 0, -1)[1]}",
            ].join("\n"),
          }),
          payload: [k("value"), k("counter"), k("zset"), "payload", "2", "10", "member"],
          check: `same(msg.payload, ["payload", "2", "member"]);`,
        },
        {
          id: "stored",
          node: luaNode({ stored: true, func: "return redis.call('INCR', KEYS[1])" }),
          payload: [k("stored-counter")],
          check: "assert.equal(typeof msg.payload, 'number');",
        },
        {
          id: "fn",
          node: luaNode({
            mode: "function",
            readonly: false,
            func: lib("t4clusterlib", "t4clusterfn"),
            fname: "t4clusterfn",
          }),
          payload: [k("fn"), "fn-value"],
          check: `assert.equal(msg.payload, "fn-value");`,
        },
        {
          id: "ro",
          node: luaNode({
            mode: "script",
            readonly: true,
            stored: false,
            func: "return redis.call('GET', KEYS[1])",
          }),
          payload: [k("ro")],
          check: `assert.equal(msg.payload, "ro-value");`,
        },
        {
          id: "blk-script",
          node: luaNode({
            mode: "script",
            readonly: false,
            stored: false,
            block: true,
            func: "redis.call('SET', KEYS[1], ARGV[1]); return redis.call('GET', KEYS[1])",
          }),
          payload: [k("blk"), "s-value"],
          check: `assert.equal(msg.payload, "s-value");`,
        },
        {
          id: "blk-fn",
          node: luaNode({
            mode: "function",
            readonly: false,
            block: true,
            func: lib("t4blockclusterlib", "t4blockclusterfn"),
            fname: "t4blockclusterfn",
          }),
          payload: [k("blkfn"), "f-value"],
          check: `assert.equal(msg.payload, "f-value");`,
        },
      ];
      await cluster.set(k("ro"), "ro-value");
      await nr.deploy(caseFlow(config(), cases));
      await statusOf(nr, "stored", "script loaded");
      await statusOf(nr, "fn", "library loaded");
      await statusOf(nr, "blk-fn", "library loaded");
      await runSequence(nr, cases.slice(0, 2));
      assert.equal(await cluster.get(k("stored-counter")), "1");
      // every cached script is gone: the next run takes the NOSCRIPT recovery path
      for (const node of cluster.nodes("master")) {
        await node.script("flush");
      }
      await runSequence(nr, cases.slice(1, 2));
      assert.equal(await cluster.get(k("stored-counter")), "2");
      await runSequence(nr, cases.slice(2));
      // FUNCTION LOAD reached every primary, so an FCALL routed to any shard resolves
      for (const master of cluster.nodes("master")) {
        const libs = await master.function("list", "libraryname", "t4clusterlib");
        assert.equal(libs.length, 1, `library on ${master.options.port}`);
      }
    }
  );

  it("the library load fails at once when one primary rejects and another stalls", T, async () => {
    const [rejecting, stalling] = cluster.nodes("master");
    // FUNCTION LOAD is node-local: deny it on one primary, and pause writes on the other.
    await rejecting.call("ACL", "SETUSER", user, "-function|load");
    await stalling.call("CLIENT", "PAUSE", "10000", "WRITE");
    try {
      const cases = [
        {
          id: "failfast",
          node: luaNode({
            mode: "function",
            readonly: false,
            keyval: 0,
            func: lib("t4failfastlib", "t4failfastfn"),
            fname: "t4failfastfn",
          }),
        },
      ];
      await nr.deploy(caseFlow(config(), cases));
      // the stalled primary would hold the load for 10 s; the rejection ends it first
      await statusOf(nr, "failfast", "library not loaded", { ms: 5000 });
    } finally {
      await stalling.call("CLIENT", "UNPAUSE");
      await rejecting.call("ACL", "SETUSER", user, "+function|load");
    }
  });
});
