"use strict";

// redis-config, redis-command, redis-in/out and redis-lua-script through Redis Sentinel
// discovery, on the real Node-RED harness. Runs only for the Sentinel deployments. The routing
// classes come from helpers/cluster-prone.js; everything is observed through the admin API,
// /comms and direct clients. The failover case runs last: it changes the primary.
const { describe, it, before, after } = require("node:test");
const { on } = require("node:events");
const assert = require("node:assert/strict");
const Redis = require("ioredis");
const { authCases, routingClasses } = require("./helpers/cluster-prone");
const { startNodeRed } = require("./helpers/node-red");
const {
  caseFlow,
  runOne,
  runPubsubBlocking,
  runSequence,
  statusOf,
} = require("./helpers/topology");
const { catchNode, debug, flow, inject } = require("./helpers/flows");

// The same spec runs against the Valkey Sentinel deployment (valkey-sentinel-auth).
const describeSentinel = ["sentinel-auth", "valkey-sentinel-auth"].includes(
  process.env.REDIS_DEPLOYMENT
)
  ? describe
  : describe.skip;

const P = "test:t4:sentinel:";
const T = { timeout: 60_000 };
const user = process.env.REDIS_USERNAME;
const MASTER = process.env.REDIS_SENTINEL_MASTER_NAME || "mymaster";

const sentinelEndpoints = () =>
  (process.env.REDIS_SENTINELS || "127.0.0.1:26379,127.0.0.1:26380,127.0.0.1:26381")
    .split(",")
    .map((item) => {
      const [host, port] = item.split(":");
      return { host, port: Number(port) };
    });

const sentinelOptions = (extra = {}) => ({
  sentinels: sentinelEndpoints(),
  name: MASTER,
  connectTimeout: 1000,
  maxRetriesPerRequest: 1,
  username: user,
  password: process.env.REDIS_PASSWORD,
  ...extra,
});

const config = (extra) => ({
  id: "config1",
  type: "redis-config",
  name: "SentinelAuth",
  options: JSON.stringify(sentinelOptions(extra)),
  optionsType: "json",
  cluster: false,
});

const directSentinel = () =>
  new Redis({ ...sentinelEndpoints()[0], connectTimeout: 1000, retryStrategy: null });

const luaNode = (fields) => ({ type: "redis-lua-script", block: false, keyval: 1, ...fields });
const lib = (name, fn) =>
  `#!lua name=${name}\nredis.register_function('${fn}', function(keys, args) redis.call('SET', keys[1], args[1]); return redis.call('GET', keys[1]) end)`;

describeSentinel("Redis Sentinel auth deployment", () => {
  let nr;
  let admin;
  let classes;

  const cleanup = async () => {
    const keys = await admin.keys(`${P}*`);
    for (const key of keys) {
      await admin.del(key);
    }
  };

  before(async () => {
    nr = await startNodeRed();
    try {
      admin = new Redis(sentinelOptions());
      await cleanup();
      // EVALSHA needs the script on the primary
      const scriptSha = await admin.script(
        "load",
        "redis.call('SET', KEYS[1], ARGV[1]); redis.call('SET', KEYS[2], ARGV[1]); return {redis.call('GET', KEYS[1]), redis.call('GET', KEYS[2])}"
      );
      classes = routingClasses(P, { scriptSha, transaction: true });
      await nr.deploy(caseFlow(config(), [...authCases(user), ...Object.values(classes).flat()]));
    } catch (err) {
      admin?.disconnect();
      await nr.stop();
      throw err;
    }
  });

  after(async () => {
    try {
      if (admin) {
        await cleanup();
      }
    } finally {
      admin?.disconnect();
      await nr.stop();
    }
  });

  it("redis-config's connection test discovers the primary and verifies its role", T, async () => {
    const res = await nr.api("POST", "/redis-config/test", {
      id: "config1",
      cluster: false,
      optionsType: "json",
      options: JSON.stringify(sentinelOptions()),
    });
    assert.equal(res.success, true);
    assert.equal(res.response, "PONG");
    assert.equal(res.roleVerified, true);
    assert.ok(res.durationMs < 11_000);
  });

  it(
    "redis-config's connection test accepts the replica that role slave-master picks",
    T,
    async () => {
      // With no healthy replica, slave-master uses the master and this test proves nothing.
      const sentinel = directSentinel();
      try {
        const replicas = await sentinel.call("SENTINEL", "REPLICAS", MASTER);
        const healthy = replicas.some((flat) => {
          const fields = {};
          for (let i = 0; i < flat.length; i += 2) {
            fields[flat[i]] = flat[i + 1];
          }
          return fields.flags === "slave" && fields["master-link-status"] === "ok";
        });
        assert.ok(healthy, "no healthy replica");
      } finally {
        sentinel.disconnect();
      }
      const res = await nr.api("POST", "/redis-config/test", {
        id: "config1",
        cluster: false,
        optionsType: "json",
        options: JSON.stringify(sentinelOptions({ role: "slave-master" })),
      });
      assert.equal(res.success, true, JSON.stringify(res));
      assert.equal(res.roleVerified, true);
    }
  );

  it("redis-command runs on the authenticated Sentinel connection", T, async () => {
    await runSequence(nr, authCases(user));
  });

  for (const name of Object.keys(routingClasses(P, { transaction: true }))) {
    it(`routes ${name} through Sentinel discovery`, T, async () => {
      await runSequence(nr, classes[name]);
    });
  }

  it("redis-in subscribes and runs a blocking list read through Sentinel", T, async () => {
    const listKey = `${P}blocking:list`;
    await runPubsubBlocking(nr, config(), {
      channel: `${P}pubsub`,
      listKey,
      push: () => admin.rpush(listKey, "queued"),
    });
  });

  it(
    "redis-lua-script runs scripts and functions, each block node on its own connection",
    T,
    async () => {
      // The connectionName shows, server side, that each block node opened its own connection
      // while the other nodes share one pooled connection: 1 shared + 1 per block node.
      const CONN_NAME = "t4-sentinel-lua";
      const cases = [
        {
          id: "shared",
          node: luaNode({ keyval: 0, stored: false, func: "return 1" }),
          check: "assert.equal(msg.payload, 1);",
        },
        {
          id: "script",
          node: luaNode({
            stored: false,
            func: "redis.call('SET', KEYS[1], ARGV[1])\nreturn redis.call('GET', KEYS[1])",
          }),
          payload: [`${P}lua`, "script-value"],
          check: `assert.equal(msg.payload, "script-value");`,
        },
        {
          id: "fn",
          node: luaNode({
            mode: "function",
            readonly: false,
            func: lib("t4sentinellib", "t4sentinelfn"),
            fname: "t4sentinelfn",
          }),
          payload: [`${P}fn`, "fn-value"],
          check: `assert.equal(msg.payload, "fn-value");`,
        },
        {
          // reads back what the function wrote
          id: "ro",
          node: luaNode({
            mode: "script",
            readonly: true,
            stored: false,
            func: "return redis.call('GET', KEYS[1])",
          }),
          payload: [`${P}fn`],
          check: `assert.equal(msg.payload, "fn-value");`,
        },
        {
          id: "blk-script",
          node: luaNode({
            stored: false,
            block: true,
            func: "redis.call('SET', KEYS[1], ARGV[1]); return redis.call('GET', KEYS[1])",
          }),
          payload: [`${P}blk`, "s-value"],
          check: `assert.equal(msg.payload, "s-value");`,
        },
        {
          id: "blk-fn",
          node: luaNode({
            mode: "function",
            readonly: false,
            block: true,
            func: lib("t4blocksentinellib", "t4blocksentinelfn"),
            fname: "t4blocksentinelfn",
          }),
          payload: [`${P}blkfn`, "f-value"],
          check: `assert.equal(msg.payload, "f-value");`,
        },
      ];
      await nr.deploy(caseFlow(config({ connectionName: CONN_NAME }), cases));
      await statusOf(nr, "fn", "library loaded");
      await statusOf(nr, "blk-fn", "library loaded");
      await runSequence(nr, cases);
      const named = (await admin.client("list"))
        .split("\n")
        .filter((line) => line.includes(` name=${CONN_NAME} `));
      assert.equal(
        named.length,
        3,
        `expected 3 connections named ${CONN_NAME}, got ${named.length}:\n${named.join("\n")}`
      );
    }
  );

  it("a Role change to Replica moves the config's nodes to a replica", T, async () => {
    const name = "t4-sentinel-role";
    // The same nodes in both deploys: only the config changes.
    const probe = (id, command, topic, payload) => [
      inject(`i-${id}`, payload, [`c-${id}`], topic),
      {
        id: `c-${id}`,
        type: "redis-command",
        server: "config1",
        command,
        name: command,
        topic: "",
        params: "[]",
        wires: [[`d-${id}`]],
      },
      catchNode(`x-${id}`, [`c-${id}`], [`d-${id}`]),
      debug(`d-${id}`),
    ];
    const nodes = flow(probe("f1-role", "ROLE"), probe("f1-set", "SET", `${P}f1`, "v"));
    const onMaster = async () =>
      (await admin.client("list")).split("\n").filter((line) => line.includes(` name=${name} `));

    await nr.deploy([config({ connectionName: name }), ...nodes]);
    assert.equal((await runOne(nr, { id: "f1-role" })).payload[0], "master");
    assert.equal((await runOne(nr, { id: "f1-set" })).payload, "OK");
    assert.equal((await onMaster()).length, 1, "one shared connection on the master");

    await nr.deploy([config({ connectionName: name, role: "slave" }), ...nodes], "nodes");
    assert.equal((await runOne(nr, { id: "f1-role" })).payload[0], "slave");
    assert.match((await runOne(nr, { id: "f1-set" })).error?.message ?? "", /READONLY/);
    assert.deepEqual(await onMaster(), [], "the old master connection is still open");
  });

  it("redis-command reconnects through Sentinel after a failover", T, async () => {
    const key = `${P}failover`;
    const set = (id, value) => ({
      id,
      command: "SET",
      topic: key,
      payload: value,
      check: `assert.equal(msg.payload, "OK");`,
    });
    const get = (id, value) => ({
      id,
      command: "GET",
      topic: key,
      check: `assert.equal(msg.payload, ${JSON.stringify(value)});`,
    });
    const before = [set("set1", "before"), get("get1", "before")];
    const afterCases = [set("set2", "after"), get("get2", "after")];
    // INFO through the same config reports which server handled the command
    const probe = [
      inject("i-role", undefined, ["c-role"]),
      {
        id: "c-role",
        type: "redis-command",
        server: "config1",
        command: "INFO",
        name: "INFO",
        topic: "",
        params: "[]",
        wires: [["f-role"]],
      },
      {
        id: "f-role",
        type: "function",
        outputs: 1,
        func: `const text = String(msg.payload);
return { payload: { role: /^role:(\\w+)/m.exec(text)?.[1], port: Number(/^tcp_port:(\\d+)/m.exec(text)?.[1]) } };`,
        wires: [["d-role"]],
      },
      catchNode("x-role", ["c-role"], ["d-role"]),
      debug("d-role"),
    ];
    await nr.deploy([...caseFlow(config(), [...before, ...afterCases], probe)]);
    await runSequence(nr, before);

    // +switch-master is the event that ends the failover: subscribe before asking for it
    const cursor = nr.mark();
    const subscriber = directSentinel();
    const requester = directSentinel();
    let promoted;
    try {
      await subscriber.subscribe("+switch-master");
      const switched = on(subscriber, "message", { signal: AbortSignal.timeout(40_000) });
      await requester.call("SENTINEL", "failover", MASTER);
      for await (const [, message] of switched) {
        assert.match(message, new RegExp(`^${MASTER} `));
        // "<name> <old host> <old port> <new host> <new port>"
        const [, , oldPort, , newPort] = message.split(" ");
        assert.notEqual(newPort, oldPort);
        promoted = Number(newPort);
        break;
      }
    } finally {
      subscriber.disconnect();
      requester.disconnect();
    }

    // The node's connection to the old primary is closed by Sentinel: wait for its reconnect
    // sequence, then ask the server it reached. A reconnect that lands on a node that is not
    // yet the promoted primary is retried only on the next reconnect event.
    const status = (text) => (d, rec) => rec.id === "c-role" && d.text === text;
    let from = cursor;
    for (;;) {
      await nr.waitFor("status", status("connected"), {
        after: from,
        ms: 40_000,
        sequence: [status("reconnecting")],
      });
      from = nr.mark();
      const reply = (await runOne(nr, { id: "role" })).payload;
      if (reply?.role === "master" && reply.port === promoted) {
        break;
      }
    }
    await runSequence(nr, afterCases);
  });
});
