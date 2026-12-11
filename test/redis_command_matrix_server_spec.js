"use strict";

// Reply and argument shapes the redis-command node produces for the key, stream, server and
// Redis 8.10/8.12 command families, on the real Node-RED harness (docs/PLAN.md S2, 6.7).
// One deploy holds every row: inject -> redis-command -> check (exact shape, asserted inside
// the runtime) -> debug. Rows are seeded through a direct client, so they are independent and
// run in one pass. Two rows (SLOWLOG, a CONFIG change) need global server state: they run
// afterwards one at a time and restore it in finally. Rows for commands the server does not
// have (Valkey lacks the Array, Vector Set and module families) are skipped from COMMAND INFO.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { on } = require("node:events");
const { isCallSyntaxSupported } = require("./helpers/capability");
const { directRedis, redisConfigNode } = require("./helpers/deployment");
const { catchNode, check, debug, flow, inject } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const CONFIG = redisConfigNode("config1", "Local");
const T = { timeout: 60_000 };
const P = "test:t4:matrix_server:";
const k = (name) => P + name;
const ACL_USER = "test_t4_matrix_server";
const INDEXES = [k("ft:create"), k("ft:info"), k("ft:alias")];

// In-flow checks. They run inside Node-RED's Function VM, so compare JSON text, never
// deepStrictEqual against a literal (the array and Map realms differ).
const eq = (value) =>
  `assert.equal(JSON.stringify(msg.payload), ${JSON.stringify(JSON.stringify(value))});`;
const NUM = "assert.equal(typeof msg.payload, 'number');";
const STR = "assert.equal(typeof msg.payload, 'string');";
const ARR = "assert.ok(Array.isArray(msg.payload));";
const AT = "const at = (n) => msg.payload[msg.payload.indexOf(n) + 1];";
// ioredis' legacy mapping turns a RESP3 map into a flat [key, value, ...] array.
const FLAT = `${ARR} assert.equal(msg.payload.length % 2, 0);`;

const seedStream = async (c, key, entries = 2) => {
  for (let i = 1; i <= entries; i++) {
    await c.xadd(key, `${i}-1`, `f${i}`, `v${i}`);
  }
};
const seedGroup = async (c, key, { pending = false } = {}) => {
  await seedStream(c, key);
  await c.xgroup("CREATE", key, "g", "0");
  if (pending) {
    await c.xreadgroup("GROUP", "g", "c1", "COUNT", 1, "STREAMS", key, ">");
  }
};
const E1 = ["1-1", ["f1", "v1"]];
const E2 = ["2-1", ["f2", "v2"]];

// Starts a MONITOR client before the command is injected. blocked() resolves when the command
// on `key` shows up in MONITOR and CLIENT LIST marks its connection blocked (flag b).
async function watchBlocked(client, cmd, key) {
  const monitor = directRedis({ monitor: true, maxRetriesPerRequest: 0 });
  try {
    const records = on(monitor, "monitor", { signal: AbortSignal.timeout(15_000) });
    const entered = on(monitor, "monitoring", { signal: AbortSignal.timeout(10_000) });
    for await (const _ of entered) {
      break;
    }
    return {
      async blocked() {
        let source;
        for await (const [, args, src] of records) {
          if (String(args[0]).toLowerCase() === cmd && args.includes(key)) {
            source = src;
            break;
          }
        }
        const line = (await client.client("LIST"))
          .split("\n")
          .find((l) => l.includes(`addr=${source} `));
        assert.match(line, /flags=\w*b/, "the read is blocked on its own connection");
        return source;
      },
      close: () => monitor.disconnect(),
    };
  } catch (err) {
    monitor.disconnect();
    throw err;
  }
}

const ROWS = [];
// shape names the reply the node must hand on; opts: topic, payload, seed(c, row), check,
// needs (command names that must exist), probe (call args that must not be a syntax error),
// block (dedicated connection), error (the failure reaches a Catch node), pre (Function node
// code that builds the message), late ({ setup, during, verify(client, row, reply), teardown }: global state or a read that
// must be seen blocked first; run after the table, one at a time, `during` after the inject).
const row = (cmd, shape, opts) => ROWS.push({ id: `r${ROWS.length}`, cmd, shape, ...opts });

// --- key family ---
row("EXISTS", "int; topic plus array payload are both arguments", {
  topic: k("exists"),
  payload: [k("exists:missing")],
  seed: (c) => c.set(k("exists"), "v"),
  check: eq(1),
});
row("TYPE", "status string", {
  topic: k("type"),
  seed: (c) => c.set(k("type"), "v"),
  check: eq("string"),
});
row("RENAME", "OK; scalar payload is one argument", {
  topic: k("rename"),
  payload: k("rename:to"),
  seed: (c) => c.set(k("rename"), "v"),
  check: eq("OK"),
});
row("EXPIRE", "int 1; number payload", {
  topic: k("expire"),
  payload: 100,
  seed: (c) => c.set(k("expire"), "v"),
  check: eq(1),
});
row("PEXPIREAT", "int 1; millisecond timestamp argument", {
  topic: k("pexpireat"),
  payload: Date.now() + 100_000,
  seed: (c) => c.set(k("pexpireat"), "v"),
  check: eq(1),
});
row("PERSIST", "int 1", {
  topic: k("persist"),
  seed: (c) => c.set(k("persist"), "v", "EX", 100),
  check: eq(1),
});
row("TTL", "number of seconds", {
  topic: k("ttl"),
  seed: (c) => c.set(k("ttl"), "v", "EX", 100),
  check: `${NUM} assert.ok(msg.payload > 0 && msg.payload <= 100);`,
});
row("EXPIRETIME", "number (unix seconds)", {
  topic: k("expiretime"),
  seed: (c) => c.set(k("expiretime"), "v", "EX", 100),
  check: `${NUM} assert.ok(msg.payload > 1e9);`,
});
row("UNLINK", "int; array payload of keys", {
  payload: [k("unlink:a"), k("unlink:b")],
  seed: async (c) => c.mset(k("unlink:a"), "1", k("unlink:b"), "2"),
  check: eq(2),
});
row("KEYS", "array of key names", {
  payload: k("keys:*"),
  seed: (c) => c.mset(k("keys:a"), "1", k("keys:b"), "2"),
  check: `${ARR} assert.equal(JSON.stringify(msg.payload.slice().sort()), ${JSON.stringify(JSON.stringify([k("keys:a"), k("keys:b")]))});`,
});
row("SCAN", "[cursor string, array of keys]", {
  payload: ["0", "MATCH", k("scan:*"), "COUNT", "1000"],
  seed: (c) => c.set(k("scan:a"), "1"),
  check: `${ARR} assert.equal(msg.payload.length, 2); ${STR.replace("msg.payload", "msg.payload[0]")} assert.ok(Array.isArray(msg.payload[1])); assert.ok(msg.payload[1].includes(${JSON.stringify(k("scan:a"))}));`,
});
row("COPY", "int 1", {
  topic: k("copy"),
  payload: k("copy:to"),
  seed: (c) => c.set(k("copy"), "v"),
  check: eq(1),
});
row("SORT", "array of strings (numeric sort, DESC)", {
  topic: k("sort"),
  payload: ["DESC"],
  seed: (c) => c.rpush(k("sort"), "3", "1", "2"),
  check: eq(["3", "2", "1"]),
});
row("SORT_RO", "array of strings; LIMIT with numbers", {
  topic: k("sort_ro"),
  payload: ["LIMIT", 0, 1],
  seed: (c) => c.rpush(k("sort_ro"), "3", "1", "2"),
  check: eq(["1"]),
});
row("RANDOMKEY", "key name string", {
  seed: (c) => c.set(k("randomkey"), "v"),
  check: `${STR} assert.ok(msg.payload.length > 0);`,
});
row("DUMP", "string (call() decodes the binary reply)", {
  topic: k("dump"),
  seed: (c) => c.set(k("dump"), "hello"),
  check: `${STR} assert.ok(msg.payload.length > 0);`,
});
row("RESTORE", "OK; a Buffer argument reaches Redis intact", {
  seed: async (c, r) => {
    await c.set(k("restore:src"), "hello");
    const dump = await c.callBuffer("DUMP", k("restore:src"));
    r.pre = `msg.payload = [${JSON.stringify(k("restore"))}, 0, Buffer.from(${JSON.stringify(dump.toString("base64"))}, "base64")]; return msg;`;
  },
  check: eq("OK"),
});
row("OBJECT", "ENCODING as topic, key as payload: string", {
  topic: "ENCODING",
  payload: k("object"),
  seed: (c) => c.set(k("object"), "helloworld"),
  check: `${STR} assert.ok(msg.payload.length > 0);`,
});
row("OBJECT", "REFCOUNT in an array payload: number", {
  payload: ["REFCOUNT", k("object")],
  check: `${NUM} assert.ok(msg.payload >= 1);`,
});

// --- stream family (explicit ids, so every reply is exact) ---
row("XADD", "entry id string", {
  topic: k("xadd"),
  payload: ["*", "f", "v"],
  check: `${STR} assert.match(msg.payload, /^\\d+-\\d+$/);`,
});
row("XLEN", "int; key as the payload", {
  payload: k("xlen"),
  seed: (c) => seedStream(c, k("xlen")),
  check: eq(2),
});
row("XRANGE", "[[id, [field, value]]]", {
  topic: k("xrange"),
  payload: ["-", "+"],
  seed: (c) => seedStream(c, k("xrange")),
  check: eq([E1, E2]),
});
row("XREVRANGE", "[[id, [field, value]]], newest first", {
  topic: k("xrevrange"),
  payload: ["+", "-"],
  seed: (c) => seedStream(c, k("xrevrange")),
  check: eq([E2, E1]),
});
row("XREAD", "legacy [[stream, [[id, fields]]]] (lowercase dispatch)", {
  payload: ["COUNT", "10", "STREAMS", k("xread"), "0"],
  seed: (c) => seedStream(c, k("xread")),
  check: eq([[k("xread"), [E1, E2]]]),
});
row("XREAD", "MAXCOUNT caps the total across streams, per-stream COUNT still applies", {
  payload: ["COUNT", "2", "MAXCOUNT", "3", "STREAMS", k("xread:m1"), k("xread:m2"), "0", "0"],
  probe: ["XREAD", "MAXCOUNT", "1", "STREAMS", k("xread:probe"), "0"],
  seed: async (c) => {
    await seedStream(c, k("xread:m1"), 3);
    await seedStream(c, k("xread:m2"), 3);
  },
  check: `const p = msg.payload; assert.equal(p.length, 2); assert.equal(p[0][0], ${JSON.stringify(k("xread:m1"))}); assert.equal(p[0][1].length, 2); assert.equal(p[1][0], ${JSON.stringify(k("xread:m2"))}); assert.equal(p[1][1].length, 1);`,
});
row("XREADGROUP", "legacy [[stream, [[id, fields]]]] (lowercase dispatch)", {
  payload: ["GROUP", "g", "c1", "COUNT", "1", "STREAMS", k("xreadgroup"), ">"],
  seed: (c) => seedGroup(c, k("xreadgroup")),
  check: eq([[k("xreadgroup"), [E1]]]),
});
row("XREADGROUP", "COUNT with MAXSIZE keeps the legacy shape", {
  payload: ["GROUP", "g", "c1", "COUNT", "2", "MAXSIZE", "1", "STREAMS", k("xreadgroup:m"), ">"],
  probe: ["XREAD", "MAXSIZE", "1", "STREAMS", k("xreadgroup:probe"), "0"],
  seed: (c) => seedGroup(c, k("xreadgroup:m")),
  check: `const p = msg.payload; assert.equal(p.length, 1); assert.equal(p[0][0], ${JSON.stringify(k("xreadgroup:m"))}); assert.equal(p[0][1].length, 1);`,
});
row("XACK", "int", {
  topic: k("xack"),
  payload: ["g", "1-1"],
  seed: (c) => seedGroup(c, k("xack"), { pending: true }),
  check: eq(1),
});
row("XPENDING", "summary [count, min, max, [[consumer, count]]]", {
  payload: [k("xpending"), "g"],
  seed: (c) => seedGroup(c, k("xpending"), { pending: true }),
  check: eq([1, "1-1", "1-1", [["c1", "1"]]]),
});
row("XPENDING", "extended [[id, consumer, idle, deliveries]]", {
  payload: [k("xpending:x"), "g", "-", "+", "10"],
  seed: (c) => seedGroup(c, k("xpending:x"), { pending: true }),
  check: `const p = msg.payload; assert.equal(p.length, 1); assert.equal(p[0][0], "1-1"); assert.equal(p[0][1], "c1"); assert.equal(typeof p[0][2], "number"); assert.equal(p[0][3], 1);`,
});
row("XCLAIM", "[[id, fields]]", {
  payload: [k("xclaim"), "g", "c2", "0", "1-1"],
  seed: (c) => seedGroup(c, k("xclaim"), { pending: true }),
  check: eq([E1]),
});
row("XAUTOCLAIM", "[next id, [[id, fields]], [deleted ids]]", {
  payload: [k("xautoclaim"), "g", "c2", "0", "0-0"],
  seed: (c) => seedGroup(c, k("xautoclaim"), { pending: true }),
  check: eq(["0-0", [E1], []]),
});
row("XSETID", "OK", {
  payload: [k("xsetid"), "9999999999999-0"],
  seed: (c) => seedStream(c, k("xsetid")),
  check: eq("OK"),
});
row("XTRIM", "int deleted", {
  topic: k("xtrim"),
  payload: ["MAXLEN", "1"],
  seed: (c) => seedStream(c, k("xtrim")),
  check: eq(1),
});
row("XDEL", "int; id as the payload", {
  topic: k("xdel"),
  payload: "1-1",
  seed: (c) => seedStream(c, k("xdel")),
  check: eq(1),
});
row("XGROUP", "CREATE returns OK", {
  payload: ["CREATE", k("xgroup"), "mygrp", "0"],
  seed: (c) => seedStream(c, k("xgroup")),
  check: eq("OK"),
});
row("XINFO", "STREAM: RESP3 map flattened to [key, value, ...]", {
  payload: ["STREAM", k("xinfo")],
  seed: (c) => seedGroup(c, k("xinfo")),
  check: `${AT} ${FLAT} assert.equal(msg.payload[0], "length"); assert.equal(at("length"), 2); assert.equal(at("last-generated-id"), "2-1"); assert.equal(JSON.stringify(at("first-entry")), ${JSON.stringify(JSON.stringify(E1))});`,
});
row("XINFO", "GROUPS: array of flattened maps", {
  payload: ["GROUPS", k("xinfo")],
  check: `${ARR} assert.equal(JSON.stringify(msg.payload.map((g) => g.slice(0, 4))), '[["name","g","consumers",0]]');`,
});
row("XNACK", "int 1 (8.10+)", {
  payload: [k("xnack"), "g", "FAIL", "IDS", 1, "1-1"],
  needs: ["XNACK"],
  seed: (c) => seedGroup(c, k("xnack"), { pending: true }),
  check: eq(1),
});

// --- Redis 8.10 / 8.12 families (skipped where the server lacks the command) ---
row("ARSET", "int; topic key plus [index, value]", {
  topic: k("arset"),
  payload: [0, "hello"],
  needs: ["ARSET"],
  check: eq(1),
});
row("VADD", "int 1; mixed string and number arguments", {
  payload: [k("vadd"), "VALUES", 3, 1, 2, 3, "elem1"],
  needs: ["VADD"],
  check: eq(1),
});
row("VSIM", "array of elements (lowercase dispatch)", {
  payload: [k("vsim"), "VALUES", "3", "1", "2", "3"],
  needs: ["VSIM"],
  seed: (c) => c.call("VADD", k("vsim"), "VALUES", 3, 1, 2, 3, "elem1"),
  check: eq(["elem1"]),
});
row("VSIM", "WITHSCORES keeps the legacy flat [element, score] pairs", {
  payload: [k("vsim"), "VALUES", "3", "1", "2", "3", "WITHSCORES"],
  needs: ["VSIM"],
  check: `${ARR} assert.equal(msg.payload.length, 2); assert.equal(msg.payload[0], "elem1");`,
});
row("INCREX", "[value, value]", {
  topic: k("increx"),
  payload: ["BYINT", 5, "EX", 60],
  needs: ["INCREX"],
  check: eq([5, 5]),
});
row("JSON.SET", "OK", {
  payload: [k("json"), "$", JSON.stringify({ a: 1 })],
  needs: ["JSON.SET"],
  check: eq("OK"),
});
row("JSON.GET", "JSON text string", {
  payload: [k("json:get")],
  needs: ["JSON.GET"],
  seed: (c) => c.call("JSON.SET", k("json:get"), "$", '{"a":1}'),
  check: eq('{"a":1}'),
});
row("BF.RESERVE", "OK", {
  payload: [k("bf"), "0.01", "1000"],
  needs: ["BF.RESERVE"],
  check: eq("OK"),
});
row("BF.EXISTS", "int 1", {
  payload: [k("bf:e"), "x"],
  needs: ["BF.EXISTS"],
  seed: async (c) => {
    await c.call("BF.RESERVE", k("bf:e"), "0.01", "1000");
    await c.call("BF.ADD", k("bf:e"), "x");
  },
  check: eq(1),
});
row("CF.EXISTS", "int 1", {
  payload: [k("cf"), "x"],
  needs: ["CF.EXISTS"],
  seed: async (c) => {
    await c.call("CF.RESERVE", k("cf"), "1000");
    await c.call("CF.ADD", k("cf"), "x");
  },
  check: eq(1),
});
row("CMS.QUERY", "array of ints", {
  payload: [k("cms"), "hello"],
  needs: ["CMS.QUERY"],
  seed: async (c) => {
    await c.call("CMS.INITBYDIM", k("cms"), "1000", "5");
    await c.call("CMS.INCRBY", k("cms"), "hello", "1");
  },
  check: eq([1]),
});
row("TOPK.QUERY", "array of ints", {
  payload: [k("topk"), "hello"],
  needs: ["TOPK.QUERY"],
  seed: async (c) => {
    await c.call("TOPK.RESERVE", k("topk"), "10");
    await c.call("TOPK.ADD", k("topk"), "hello");
  },
  check: eq([1]),
});
row("TDIGEST.QUANTILE", "array of numeric strings", {
  payload: [k("tdigest"), "0.5"],
  needs: ["TDIGEST.QUANTILE"],
  seed: async (c) => {
    await c.call("TDIGEST.CREATE", k("tdigest"));
    await c.call("TDIGEST.ADD", k("tdigest"), "1", "2", "3", "4", "5");
  },
  check: eq(["3"]),
});
row("TS.CREATE", "OK; the topic is the only argument", {
  topic: k("ts:create"),
  needs: ["TS.CREATE"],
  check: eq("OK"),
});
row("TS.GET", "[timestamp, value string]", {
  payload: [k("ts:get")],
  needs: ["TS.GET"],
  seed: async (c) => {
    await c.call("TS.CREATE", k("ts:get"));
    await c.call("TS.ADD", k("ts:get"), "500", "42");
  },
  check: eq([500, "42"]),
});
row("TS.READ", "[[timestamp, value]] (8.10)", {
  payload: [k("ts:read"), "150"],
  needs: ["TS.READ"],
  seed: async (c) => {
    await c.call("TS.CREATE", k("ts:read"));
    await c.call("TS.ADD", k("ts:read"), "100", "1");
    await c.call("TS.ADD", k("ts:read"), "200", "2");
  },
  check: eq([[200, "2"]]),
});
// The sample is added from a direct client only after MONITOR and CLIENT LIST show the read
// blocked on its own connection, so the row cannot pass without blocking.
row("TS.READ", "BLOCK on a dedicated connection returns the sample added while it waits", {
  payload: [k("ts:block"), "0", "BLOCK", "5000", "1"],
  needs: ["TS.READ"],
  block: true,
  late: {
    async setup(c, r) {
      await c.call("TS.CREATE", k("ts:block"));
      r.watch = await watchBlocked(c, "ts.read", k("ts:block"));
    },
    async during(c, r) {
      await r.watch.blocked();
      await c.call("TS.ADD", k("ts:block"), "500", "42");
    },
    teardown: (c, r) => r.watch?.close(),
  },
  check: eq([[500, "42"]]),
});
row("TS.READ", "BLOCK timeout resolves an empty array", {
  payload: [k("ts:block:empty"), "0", "BLOCK", "100", "1"],
  needs: ["TS.READ"],
  block: true,
  seed: (c) => c.call("TS.CREATE", k("ts:block:empty")),
  check: eq([]),
});
row("FT.CREATE", "OK; option words pass through", {
  payload: [
    INDEXES[0],
    "ON",
    "HASH",
    "PREFIX",
    "1",
    k("ft:create:doc:"),
    "SCHEMA",
    "title",
    "TEXT",
  ],
  needs: ["FT.CREATE"],
  check: eq("OK"),
});
row("FT.INFO", "RESP3 map flattened to [key, value, ...]", {
  payload: [INDEXES[1]],
  needs: ["FT.INFO"],
  seed: (c) =>
    c.call(
      "FT.CREATE",
      INDEXES[1],
      "ON",
      "HASH",
      "PREFIX",
      "1",
      k("ft:info:doc:"),
      "SCHEMA",
      "t",
      "TEXT"
    ),
  check: `${AT} ${ARR} assert.equal(msg.payload[0], "index_name"); assert.equal(at("index_name"), ${JSON.stringify(INDEXES[1])});`,
});
row("FT.ALIASLIST", "array of alias names (8.10)", {
  payload: [INDEXES[2]],
  needs: ["FT.ALIASLIST"],
  seed: async (c) => {
    await c.call(
      "FT.CREATE",
      INDEXES[2],
      "ON",
      "HASH",
      "PREFIX",
      "1",
      k("ft:alias:doc:"),
      "SCHEMA",
      "t",
      "TEXT"
    );
    await c.call("FT.ALIASADD", k("ft:alias:one"), INDEXES[2]);
    await c.call("FT.ALIASADD", k("ft:alias:two"), INDEXES[2]);
  },
  check: `${ARR} assert.equal(JSON.stringify(msg.payload.slice().sort()), ${JSON.stringify(JSON.stringify([k("ft:alias:one"), k("ft:alias:two")]))});`,
});
row("BACKUP", "HELP returns an array of help lines (generic path)", {
  payload: ["HELP"],
  needs: ["BACKUP"],
  check: `${ARR} assert.match(msg.payload[0], /BACKUP/);`,
});
row("SET", "a Redis error reaches the Catch node", {
  topic: k("set:mutex"),
  payload: ["v", "NX", "XX"],
  error: true,
  check: "assert.match(msg.error.message, /ERR syntax error/);",
});

// --- server family ---
row("PING", "PONG without arguments", { check: eq("PONG") });
row("PING", "echoes a string payload", { payload: "hello", check: eq("hello") });
row("DBSIZE", "number", { check: `${NUM} assert.ok(msg.payload >= 0);` });
row("TIME", "[seconds, microseconds] strings", {
  check: `${ARR} assert.equal(msg.payload.length, 2); assert.match(msg.payload[0], /^\\d+$/); assert.match(msg.payload[1], /^\\d+$/);`,
});
row("INFO", "string; section name as payload", {
  payload: "server",
  check: `${STR} assert.match(msg.payload, /redis_version:/);`,
});
row("INFO", "string with the stats section", {
  payload: "stats",
  check: `${STR} assert.match(msg.payload, /total_commands_processed:/);`,
});
row("COMMAND", "COUNT: number", { payload: "COUNT", check: `${NUM} assert.ok(msg.payload > 0);` });
row("COMMAND", "DOCS: map flattened to [name, [key, value, ...]]", {
  payload: ["DOCS", "get"],
  check: `${ARR} assert.equal(msg.payload[0], "get"); assert.ok(Array.isArray(msg.payload[1])); assert.equal(msg.payload[1][0], "summary");`,
});
row("COMMAND", "INFO: nested arrays", {
  payload: ["INFO", "get"],
  check: `${ARR} assert.equal(msg.payload[0][0], "get"); assert.equal(msg.payload[0][1], 2); assert.ok(Array.isArray(msg.payload[0][2]));`,
});
row("CLIENT", "ID: number", { payload: "ID", check: `${NUM} assert.ok(msg.payload > 0);` });
row("CLIENT", "LIST: text, one line per client", {
  payload: "LIST",
  check: `${STR} assert.match(msg.payload, /(^|\\n)id=\\d+ /);`,
});
row("CONFIG", "GET: [name, value] pair; subcommand as topic", {
  topic: "GET",
  payload: "maxmemory",
  check: eq(["maxmemory", "0"]),
});
row("CONFIG", "GET with a pattern: flat even-length pairs", {
  payload: ["GET", "slowlog-*"],
  check: `${FLAT} assert.ok(msg.payload.length >= 4);`,
});
row("LASTSAVE", "number", { check: `${NUM} assert.ok(msg.payload > 0);` });
row("MEMORY", "USAGE: number of bytes", {
  payload: ["USAGE", k("object")],
  check: `${NUM} assert.ok(msg.payload > 0);`,
});
row("MEMORY", "STATS: map flattened to [key, value, ...]", {
  payload: "STATS",
  check: `${FLAT} assert.equal(typeof msg.payload[0], "string");`,
});
row("ACL", "WHOAMI: user name string", { payload: "WHOAMI", check: STR });
row("ACL", "LIST: array of rule strings", {
  payload: "LIST",
  check: `${ARR} assert.ok(msg.payload.length >= 1); assert.equal(typeof msg.payload[0], "string");`,
});
row("ACL", "GETUSER: map flattened to [key, value, ...]", {
  payload: ["GETUSER", "default"],
  check: `${FLAT} assert.equal(msg.payload[0], "flags"); assert.ok(Array.isArray(msg.payload[1]));`,
});
row("ACL", "SETUSER: OK (the user is deleted in after)", {
  payload: ["SETUSER", ACL_USER, "on", "nopass", "+@read", `~${P}*`],
  check: eq("OK"),
});
row("LATENCY", "LATEST: array", { payload: "LATEST", check: ARR });
row("LATENCY", "HISTOGRAM: [command, [key, value, ...]]", {
  payload: ["HISTOGRAM", "xadd"],
  seed: (c) => c.xadd(k("latency"), "*", "f", "v"),
  check: `${ARR} if (msg.payload.length) { assert.equal(msg.payload[0], "xadd"); assert.equal(msg.payload[1][0], "calls"); }`,
});
row("LOLWUT", "string", { check: `${STR} assert.ok(msg.payload.length > 0);` });
row("PUBLISH", "int subscriber count; channel as topic", {
  topic: k("channel"),
  payload: "hello",
  check: eq(0),
});
row("PUBSUB", "CHANNELS: array", { payload: ["CHANNELS", "*"], check: ARR });
row("WAIT", "number of replicas", { payload: ["0", "0"], check: eq(0) });
row("SLOWLOG", "GET: nested array, entries keep the server's extra fields", {
  payload: ["GET", "128"], // another spec may log too: find our MGET by its first key
  late: {
    async setup(c, r) {
      r.original = (await c.call("CONFIG", "GET", "slowlog-log-slower-than"))[1];
      await c.call("CONFIG", "SET", "slowlog-log-slower-than", "0");
      await c.call("SLOWLOG", "RESET");
      await c.call("MGET", ...Array.from({ length: 40 }, (_, i) => k(`slowlog:${i}`)));
    },
    // The same entry read through the direct client: the node must keep every field.
    async verify(c, _r, reply) {
      const own = (x) => x[3][1] === k("slowlog:0");
      const direct = (await c.call("SLOWLOG", "GET", "128")).find(own);
      const mine = reply.find(own);
      assert.ok(direct && mine, "MGET entry missing");
      assert.equal(mine.length, direct.length, "field count");
      assert.equal(JSON.stringify(mine), JSON.stringify(direct));
    },
    async teardown(c, r) {
      if (r.original !== undefined) {
        await c.call("CONFIG", "SET", "slowlog-log-slower-than", r.original);
      }
    },
  },
  // Redis 8.10 adds a 7th field (the original argument count); Valkey stops at 6.
  check: `${ARR} const e = msg.payload.find((x) => x[3][1] === ${JSON.stringify(k("slowlog:0"))}); assert.ok(e, "MGET entry missing"); assert.ok(e.length >= 6); assert.equal(typeof e[0], "number"); assert.ok(Array.isArray(e[3])); assert.equal(e[3].length, 32); assert.equal(e[3][0], "MGET"); assert.match(e[3][31], /more arguments/); if (e.length >= 7) assert.equal(e[6], 41);`,
});

function buildFlow(rows) {
  return [
    CONFIG,
    ...flow(
      rows.flatMap((r) => {
        const first = r.pre ? `p-${r.id}` : `c-${r.id}`;
        return [
          inject(`i-${r.id}`, r.payload, [first], r.topic),
          r.pre && {
            id: `p-${r.id}`,
            type: "function",
            outputs: 1,
            func: r.pre,
            wires: [[`c-${r.id}`]],
          },
          {
            id: `c-${r.id}`,
            type: "redis-command",
            server: "config1",
            command: r.cmd,
            name: r.cmd,
            topic: "",
            params: "[]",
            block: r.block === true,
            wires: [r.late?.verify ? [`k-${r.id}`, `raw-${r.id}`] : [`k-${r.id}`]],
          },
          r.late?.verify && debug(`raw-${r.id}`),
          catchNode(`e-${r.id}`, [`c-${r.id}`], [`k-${r.id}`]),
          // both the reply and a caught error reach the check, so a wrong outcome fails at once
          check(
            `k-${r.id}`,
            r.error
              ? `assert.ok(msg.error, "expected an error, got " + JSON.stringify(msg.payload));\n${r.check}`
              : `assert.ok(!msg.error, "unexpected error: " + msg.error?.message);\n${r.check}`,
            [`d-${r.id}`]
          ),
          debug(`d-${r.id}`),
        ].filter(Boolean);
      })
    ),
  ];
}

describe("redis-command reply matrix: key, stream, server, Redis 8.10/8.12", () => {
  let nr;
  let client;
  const results = new Map(); // row id -> { ok, detail }
  const skipped = new Map(); // row id -> reason

  const run = async (r) => {
    const cursor = nr.mark();
    await nr.inject(`i-${r.id}`);
    return cursor;
  };
  const collect = async (r, cursor) => {
    try {
      const hit = await nr.waitFor("debug", (d) => d.id === `d-${r.id}`, {
        after: cursor,
        ms: 10_000,
      });
      results.set(r.id, hit.data.msg.payload);
    } catch (err) {
      results.set(r.id, { ok: false, detail: err.message });
    }
  };

  before(async () => {
    nr = await startNodeRed();
    try {
      client = directRedis({ commandTimeout: 10_000 });
      const needs = [...new Set(ROWS.flatMap((r) => r.needs ?? []))];
      const infos = await client.call("COMMAND", "INFO", ...needs);
      const missing = new Set(needs.filter((_, i) => infos[i] === null));
      for (const r of ROWS) {
        const lacks = (r.needs ?? []).find((n) => missing.has(n));
        if (lacks) {
          skipped.set(r.id, `${lacks} is not supported by this server`);
        } else if (r.probe && !(await isCallSyntaxSupported(r.probe))) {
          skipped.set(r.id, `${r.probe[1]} is not supported by this server`);
        }
      }
      const rows = ROWS.filter((r) => !skipped.has(r.id));
      for (const r of rows) {
        await r.seed?.(client, r);
      }
      await nr.deploy(buildFlow(rows));
      const table = rows.filter((r) => !r.late);
      const cursors = [];
      for (const r of table) {
        cursors.push(await run(r));
      }
      for (const [i, r] of table.entries()) {
        await collect(r, cursors[i]);
      }
      // Global server state: one row at a time, restored in finally.
      for (const r of rows.filter((x) => x.late)) {
        try {
          await r.late.setup(client, r);
          const cursor = await run(r);
          await r.late.during?.(client, r);
          await collect(r, cursor);
          if (r.late.verify) {
            try {
              const raw = await nr.waitFor("debug", (d) => d.id === `raw-${r.id}`, {
                after: cursor,
                ms: 10_000,
              });
              await r.late.verify(client, r, raw.data.msg.payload);
            } catch (err) {
              results.set(r.id, { ok: false, detail: err.message });
            }
          }
        } finally {
          await r.late.teardown(client, r);
        }
      }
    } catch (err) {
      await cleanup(); // after() also runs, and every step here is idempotent
      throw err;
    }
  });

  async function cleanup() {
    try {
      if (client) {
        const keys = await client.keys(`${P}*`);
        if (keys.length > 0) {
          await client.del(keys);
        }
        await client.call("ACL", "DELUSER", ACL_USER);
        for (const index of INDEXES) {
          try {
            await client.call("FT.DROPINDEX", index);
          } catch (err) {
            if (!/unknown command|not found|no such index/i.test(err.message)) {
              throw err;
            }
          }
        }
      }
    } finally {
      try {
        client?.disconnect();
      } finally {
        await nr?.stop();
      }
    }
  }

  after(cleanup);

  for (const r of ROWS) {
    it(`${r.cmd}: ${r.shape}`, T, (t) => {
      if (skipped.has(r.id)) {
        t.skip(skipped.get(r.id));
        return;
      }
      const res = results.get(r.id);
      assert.ok(res, "no result recorded");
      assert.equal(res.ok, true, res.detail);
    });
  }

  it(
    "a blocked XREAD on a Block-mode command is released by redeploy, with its connection",
    T,
    async () => {
      const key = k("block:close");
      const watch = await watchBlocked(client, "xread", key);
      try {
        await nr.deploy([
          CONFIG,
          ...flow(
            inject("i-block", ["BLOCK", "0", "STREAMS", key, "$"], ["c-block"]),
            {
              id: "c-block",
              type: "redis-command",
              server: "config1",
              command: "XREAD",
              name: "XREAD",
              topic: "",
              params: "[]",
              block: true,
              wires: [["d-block"]],
            },
            debug("d-block")
          ),
        ]);
        await nr.inject("i-block");
        const source = await watch.blocked();

        const started = performance.now();
        await nr.deploy([CONFIG]); // a full deploy closes the node while the read blocks
        assert.ok(performance.now() - started < 5000, "close must not wait for the read");
        assert.ok(
          !(await client.client("LIST")).includes(`addr=${source} `),
          "the blocking connection is gone"
        );
      } finally {
        watch.close();
      }
    }
  );
});
