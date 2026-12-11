"use strict";

// AWS MemoryDB (a TLS cluster) on the real Node-RED harness. Opt-in: it needs a real MemoryDB
// and runs only with REDIS_DEPLOYMENT=memorydb and MEMORYDB_ENABLED=1 (plus MEMORYDB_ENDPOINT,
// MEMORYDB_PORT, MEMORYDB_USERNAME, MEMORYDB_PASSWORD). The routing classes come from
// helpers/cluster-prone.js.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { on } = require("node:events");
const Redis = require("ioredis");
const {
  authCases,
  crossSlotCases,
  routingClasses,
  routingKeyList,
} = require("./helpers/cluster-prone");
const { startNodeRed } = require("./helpers/node-red");
const { caseFlow, runBatch, runSequence, statusOf } = require("./helpers/topology");

const describeMemoryDb =
  process.env.REDIS_DEPLOYMENT === "memorydb" && process.env.MEMORYDB_ENABLED === "1"
    ? describe
    : describe.skip;

const P = "test:t4:memorydb:";
const T = { timeout: 90_000 };
const ENV_NAME = "AWS_MEMORYDB_OPTIONS_JSON";
const user = process.env.MEMORYDB_USERNAME;

const nodeOptions = () => [
  {
    dnsLookupStrategy: "identity",
    host: process.env.MEMORYDB_ENDPOINT,
    port: Number(process.env.MEMORYDB_PORT || 6379),
    username: user,
    password: process.env.MEMORYDB_PASSWORD,
  },
];

const config = (fields) => ({
  id: "config1",
  type: "redis-config",
  name: "AWS MemoryDB",
  options: JSON.stringify(nodeOptions()),
  optionsType: "json",
  cluster: true,
  ...fields,
});

const directMemoryDb = () =>
  new Redis.Cluster(nodeOptions(), {
    dnsLookup: (address, callback) => callback(null, address),
    redisOptions: {
      tls: {},
      username: user,
      password: process.env.MEMORYDB_PASSWORD,
      connectTimeout: 3000,
      maxRetriesPerRequest: 1,
      commandTimeout: 10_000, // a reply that never comes fails the command
    },
    enableOfflineQueue: false, // a command while disconnected fails at once, never queues
    slotsRefreshTimeout: 5000,
  });

const luaNode = (fields) => ({ type: "redis-lua-script", block: false, keyval: 1, ...fields });
const lib = (name, fn) =>
  `#!lua name=${name}\nredis.register_function('${fn}', function(keys, args) redis.call('SET', keys[1], args[1]); return redis.call('GET', keys[1]) end)`;

describeMemoryDb("AWS MemoryDB deployment", () => {
  let nr;
  let client;
  let originalEnv;

  const cleanup = async () => {
    const keys = [
      ...routingKeyList(P),
      `${P}{basic}:one`,
      ...["counter", "ro", "fn", "blk", "blkfn"].map((n) => `${P}{lua}:${n}`),
    ];
    for (const key of keys) {
      await client.del(key);
    }
  };

  before(async () => {
    // the options of the env-typed config node are read from the Node-RED child's environment
    originalEnv = process.env[ENV_NAME];
    process.env[ENV_NAME] = JSON.stringify(nodeOptions());
    try {
      nr = await startNodeRed({ timeoutMs: 60_000 });
    } catch (err) {
      restoreEnv();
      throw err;
    }
    try {
      client = directMemoryDb();
      // ioredis queues commands while cluster discovery retries, so wait for "ready" under a
      // deadline instead of a PING that can wait forever.
      for await (const _ of on(client, "ready", { signal: AbortSignal.timeout(30_000) })) {
        break;
      }
      await client.ping();
    } catch (err) {
      client?.disconnect();
      client = undefined; // after() must not clean up through a client that never connected
      restoreEnv();
      await nr.stop();
      throw err;
    }
  });

  function restoreEnv() {
    if (originalEnv === undefined) {
      delete process.env[ENV_NAME];
    } else {
      process.env[ENV_NAME] = originalEnv;
    }
  }

  after(async () => {
    try {
      if (client) {
        await cleanup();
      }
    } finally {
      client?.disconnect();
      restoreEnv();
      await nr.stop();
    }
  });

  it(
    "runs authenticated cluster command smoke and routing classes, and rejects cross-slot",
    T,
    async () => {
      // EVALSHA needs the script on every primary
      let scriptSha;
      for (const node of client.nodes("master")) {
        scriptSha = await node.script(
          "load",
          "redis.call('SET', KEYS[1], ARGV[1]); redis.call('SET', KEYS[2], ARGV[1]); return {redis.call('GET', KEYS[1]), redis.call('GET', KEYS[2])}"
        );
      }
      const classes = routingClasses(P, { scriptSha }); // no node transactions on a cluster
      await nr.deploy(
        caseFlow(config(), [
          ...authCases(user),
          ...Object.values(classes).flat(),
          ...crossSlotCases(P),
        ])
      );
      await runBatch(nr, authCases(user));
      for (const cases of Object.values(classes)) {
        await runSequence(nr, cases);
      }
      await runSequence(nr, crossSlotCases(P));
    }
  );

  it(
    "runs read-only EVAL, same-slot Lua and block mode, and FCALL when supported",
    T,
    async (t) => {
      let supportsFunctions = true;
      try {
        await client.function("list");
      } catch (err) {
        // Only a confirmed "unknown command" means the engine has no Redis Functions. An ACL,
        // transport or any other failure must fail the test, not hide the FCALL rows.
        if (!/unknown command/i.test(err.message)) {
          throw err;
        }
        supportsFunctions = false;
        t.diagnostic(`SKIPPED rows fn and blk-fn (FCALL): FUNCTION LIST failed: ${err.message}`);
      }
      const k = (name) => `${P}{lua}:${name}`;
      await client.del(k("counter")); // an interrupted run can leave it set
      const cases = [
        {
          id: "lua",
          node: luaNode({ stored: false, func: "return redis.call('INCRBY', KEYS[1], ARGV[1])" }),
          payload: [k("counter"), "3"],
          check: "assert.equal(msg.payload, 3);",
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
      ];
      if (supportsFunctions) {
        cases.push(
          {
            id: "fn",
            node: luaNode({
              mode: "function",
              readonly: false,
              func: lib("t4memorydblib", "t4memorydbfn"),
              fname: "t4memorydbfn",
            }),
            payload: [k("fn"), "fn-value"],
            check: `assert.equal(msg.payload, "fn-value");`,
          },
          {
            id: "blk-fn",
            node: luaNode({
              mode: "function",
              readonly: false,
              block: true,
              func: lib("t4blockmemorydblib", "t4blockmemorydbfn"),
              fname: "t4blockmemorydbfn",
            }),
            payload: [k("blkfn"), "f-value"],
            check: `assert.equal(msg.payload, "f-value");`,
          }
        );
      }
      await client.set(k("ro"), "ro-value");
      await nr.deploy(caseFlow(config(), cases));
      if (supportsFunctions) {
        await statusOf(nr, "fn", "library loaded");
        await statusOf(nr, "blk-fn", "library loaded");
      }
      await runSequence(nr, cases);
    }
  );

  it(
    "authenticates with env-var optionsType (cluster options JSON read from an env var)",
    T,
    async () => {
      const key = `${P}{basic}:one`;
      const cases = [
        ...authCases(user),
        {
          id: "set",
          command: "SET",
          topic: key,
          payload: "env-value",
          check: `assert.equal(msg.payload, "OK");`,
        },
        { id: "get", command: "GET", topic: key, check: `assert.equal(msg.payload, "env-value");` },
      ];
      await nr.deploy(caseFlow(config({ options: ENV_NAME, optionsType: "env" }), cases));
      await runSequence(nr, cases);
    }
  );
});
