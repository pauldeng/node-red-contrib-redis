"use strict";

// redis-command (and the "routes to its own config's DB" table for redis-command, redis-out and
// redis-lua-script) on the real Node-RED harness. One deploy holds one chain for each table row:
// inject -> source Function (builds the row's message) -> node under test -> Debug, with a Catch
// node on the same Debug. A test then reads Redis one time after the row's Debug record.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { directRedis, redisConfigNode, redisOptions } = require("./helpers/deployment");
const { catchNode, complete, debug, flow, inject } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const ENV_NAME = "NODE_RED_REDIS_RUNTIME_OPTIONS";
const CONFIG = redisConfigNode("config1", "Local");
const CONFIG_ENV = {
  id: "config-env",
  type: "redis-config",
  name: "EnvConn",
  options: ENV_NAME,
  optionsType: "env",
  cluster: false,
};
const P = "test:t4:command:";
const eq = (actual, expected) => assert.deepEqual(actual, expected);

// A message as JavaScript source: JSON cannot express `payload: undefined`.
const lit = (o) =>
  "{" +
  Object.entries(o)
    .map(([k, v]) => JSON.stringify(k) + ":" + (v === undefined ? "undefined" : JSON.stringify(v)))
    .join(",") +
  "}";

const fn = (id, func, wires) => ({ id, type: "function", outputs: 1, func, wires: [wires] });

// Row: id, command, msg(k) (the message), optional topic, params, block, seed(c, k),
// then verify(c, k, record) after completion, or error (regex on the Catch message).
function cmdRow(row) {
  const k = P + row.id;
  const id = row.id;
  return [
    inject("inj-" + id, undefined, ["src-" + id]),
    fn("src-" + id, `return ${lit(row.msg(k))};`, ["cmd-" + id]),
    {
      id: "cmd-" + id,
      type: "redis-command",
      server: "config1",
      command: row.command,
      name: row.command,
      topic: row.topic ?? "",
      params: row.params ?? "[]",
      block: Boolean(row.block),
      wires: [["dbg-" + id]],
    },
    catchNode("catch-" + id, ["cmd-" + id], ["dbg-" + id]),
    debug("dbg-" + id),
  ];
}

const SET_VALUE = (c, k, expected) => async () => assert.equal(await c.get(k), expected);

const SCALARS = [
  ["0", 0, "0"],
  ["false", false, "false"],
  ["empty-string", "", ""],
  ["5", 5, "5"],
  ["true", true, "true"],
];
const FALLBACKS = [
  ["undefined", { payload: undefined }],
  ["null", { payload: null }],
  ["absent", {}],
];
const STATIC_PARAMS = [
  ["array", ["static-value"], "static-value"],
  ["string", "static-value", "static-value"],
  ["number", 5, "5"],
  ["boolean", true, "true"],
  ["0", 0, "0"],
  ["false", false, "false"],
  ["empty-string", "", ""],
];

// msg.payload is explicit iff it is not undefined/null: falsy scalars are real arguments;
// undefined/null/absent fall back to the configured static Params.
const ROWS = [
  ...SCALARS.map(([label, payload, expected]) => ({
    id: "set-scalar-" + label,
    command: "SET",
    params: JSON.stringify(["should-not-be-used"]),
    msg: (k) => ({ topic: k, payload }),
    verify: (c, k) => SET_VALUE(c, k, expected)(),
  })),
  ...FALLBACKS.map(([label, extra]) => ({
    id: "set-fallback-" + label,
    command: "SET",
    params: JSON.stringify(["fallback-value"]),
    msg: (k) => ({ topic: k, ...extra }),
    verify: (c, k) => SET_VALUE(c, k, "fallback-value")(),
  })),
  ...STATIC_PARAMS.map(([label, value, expected]) => ({
    id: "set-static-" + label,
    command: "SET",
    params: JSON.stringify(value),
    msg: (k) => ({ topic: k }),
    verify: (c, k) => SET_VALUE(c, k, expected)(),
  })),
  // A saved null Params means "no static argument", not an ioredis empty-string argument
  // (GET would then fail with two arguments).
  {
    id: "get-null-params",
    command: "GET",
    params: "null",
    seed: (c, k) => c.set(k, "seeded-value"),
    msg: (k) => ({ topic: k }),
    verify: (c, k, rec) => assert.equal(rec.data.msg.payload, "seeded-value"),
  },
  // [] and {} are explicit zero-argument payloads that suppress Params.
  ...[
    ["empty-array", []],
    ["empty-object", {}],
  ].map(([label, payload]) => ({
    id: "get-zero-arg-" + label,
    command: "GET",
    params: JSON.stringify(["should-not-be-used"]),
    seed: (c, k) => c.set(k, "seeded-value"),
    msg: (k) => ({ topic: k, payload }),
    verify: (c, k, rec) => assert.equal(rec.data.msg.payload, "seeded-value"),
  })),
  {
    id: "malformed-params",
    command: "SET",
    params: "{not valid json",
    msg: (k) => ({ topic: k }),
    error: /Params.*JSON/i,
  },
  {
    id: "malformed-params-payload",
    command: "SET",
    params: "{not valid json",
    msg: (k) => ({ topic: k, payload: "from-payload" }),
    verify: (c, k) => SET_VALUE(c, k, "from-payload")(),
  },
  {
    id: "err-wrong-args",
    command: "GET",
    msg: () => ({ payload: ["a", "b"] }),
    error: /wrong number of arguments/i,
  },
  // ioredis registers the HSET/MSET object transform under the lowercase name only; the node
  // must apply it for the uppercase name the editor saves as well.
  ...["HSET", "hset"].map((command) => ({
    id: "hset-" + command,
    command,
    msg: (k) => ({ topic: k, payload: { field1: "val1", field2: "val2" } }),
    verify: async (c, k) => eq({ ...(await c.hgetall(k)) }, { field1: "val1", field2: "val2" }),
  })),
  ...["MSET", "mset"].map((command) => ({
    id: "mset-" + command,
    command,
    msg: (k) => ({ payload: { [k + ":a"]: "1", [k + ":b"]: "2" } }),
    verify: async (c, k) => eq(await c.mget(k + ":a", k + ":b"), ["1", "2"]),
  })),
  // Block mode uses a dedicated connection: CLIENT ID differs from the shared one.
  ...[
    ["cid-shared-a", false],
    ["cid-shared-b", false],
    ["cid-block-a", true],
    ["cid-block-b", true],
  ].map(([id, block]) => ({
    id,
    command: "CLIENT",
    block,
    msg: () => ({ payload: ["ID"] }),
    verify: (c, k, rec) => assert.equal(typeof rec.data.msg.payload, "number"),
  })),
];

// SELECT warning (R13): one warning for each node and deploy on a shared connection, none in
// Block mode. A Function node logs a sentinel warning after each reply, so the order of log
// lines (warning, sentinel, sentinel) proves "exactly one" without a negative wait.
const SELECT_ROWS = [
  { id: "select-upper", command: "SELECT", block: false },
  { id: "select-lower", command: "select", block: false },
  { id: "select-block", command: "SELECT", block: true },
];
const SELECT_WARNING = /SELECT changes the database for every node that uses this Redis config/;

function selectRow(row) {
  const id = row.id;
  return [
    inject("inj-" + id, undefined, ["cmd-" + id]),
    {
      id: "cmd-" + id,
      type: "redis-command",
      server: "config1",
      command: row.command,
      name: row.command,
      topic: "",
      params: "[0]",
      block: row.block,
      wires: [["sentinel-" + id]],
    },
    fn("sentinel-" + id, `node.warn("T4-SENTINEL:${id}");\nreturn msg;`, ["dbg-" + id]),
    debug("dbg-" + id),
  ];
}

// "routes to its own config's DB" (S4): two configs with the same display name (the editor
// default is "Local") but different ids and DBs. The pool key is the config id, so a write
// through the node on db 1 must land in db 1.
const ROUTE_ROWS = [
  { id: "command", names: ["Local", "Local"] },
  { id: "out", names: ["Local", "Local"] },
  { id: "lua", names: ["Local", "Local"] },
  { id: "lua-distinct-names", names: ["ConfigDb0", "ConfigDb1"], type: "lua" },
].map((r) => ({ ...r, type: r.type ?? r.id }));

function routeRow(row) {
  const id = row.id;
  const key = P + "route:" + id;
  const node = (db) => {
    const base = { id: `n${db}-${id}`, server: `cfg${db}-${id}`, wires: [["dbg-route-" + id]] };
    if (row.type === "command") {
      return {
        ...base,
        type: "redis-command",
        command: "SET",
        name: "SET",
        topic: "",
        params: "[]",
      };
    }
    if (row.type === "out") {
      return { ...base, type: "redis-out", command: "rpush", topic: key, obj: false, wires: [] };
    }
    return {
      ...base,
      type: "redis-lua-script",
      name: "lua" + db,
      keyval: 1,
      func: "redis.call('SET', KEYS[1], ARGV[1])\nreturn 'OK'",
      stored: false,
      block: false,
    };
  };
  const msg = row.type === "lua" ? { payload: [key, "valueB"] } : { topic: key, payload: "valueB" };
  return [
    redisConfigNode(`cfg0-${id}`, row.names[0], { db: 0 }),
    redisConfigNode(`cfg1-${id}`, row.names[1], { db: 1 }),
    node(0), // constructed first: seeds the pool with a db 0 client under its own config id
    node(1),
    inject("inj-route-" + id, undefined, ["src-route-" + id]),
    fn("src-route-" + id, `return ${lit(msg)};`, [`n1-${id}`]),
    complete("cmp-route-" + id, [`n1-${id}`], ["dbg-route-" + id]),
    catchNode("catch-route-" + id, [`n1-${id}`], ["dbg-route-" + id]),
    debug("dbg-route-" + id),
  ];
}

// The default config and the env-var config both round-trip SET, GET and DEL.
function roundTrip(id, server, value) {
  const key = P + id;
  const call = (name, command, wires) => ({
    id: `${name}-${id}`,
    type: "redis-command",
    server,
    command,
    name: command,
    topic: "",
    params: "[]",
    wires: [wires],
  });
  return [
    inject("inj-" + id, undefined, ["src-" + id]),
    fn("src-" + id, `return ${lit({ topic: key, payload: value })};`, ["set-" + id]),
    call("set", "SET", ["f1-" + id]),
    fn("f1-" + id, `return { topic: ${JSON.stringify(key)} };`, ["get-" + id]),
    call("get", "GET", ["f2-" + id]),
    fn("f2-" + id, `return { topic: ${JSON.stringify(key)}, got: msg.payload };`, ["del-" + id]),
    call("del", "DEL", ["dbg-" + id]),
    catchNode("catch-" + id, ["set-" + id, "get-" + id, "del-" + id], ["dbg-" + id]),
    debug("dbg-" + id),
  ];
}

describe("redis-command node", () => {
  let nr;
  let client;
  let client1;
  let originalEnv;
  const results = new Map();
  const dbg = (id, after) => nr.waitFor("debug", (d) => d.id === id, after && { after });

  const wipe = async () => {
    for (const c of [client, client1]) {
      const keys = await c.keys(P + "*");
      if (keys.length > 0) {
        await c.del(keys);
      }
    }
  };

  before(
    async () => {
      originalEnv = process.env[ENV_NAME];
      process.env[ENV_NAME] = JSON.stringify(redisOptions()); // the child inherits it
      nr = await startNodeRed();
      try {
        client = directRedis({ commandTimeout: 10_000 });
        client1 = directRedis({ db: 1, commandTimeout: 10_000 });
        await wipe();
        for (const row of ROWS) {
          await row.seed?.(client, P + row.id);
        }
        await nr.deploy([
          CONFIG,
          CONFIG_ENV,
          ...flow(
            ...ROWS.map(cmdRow),
            ...SELECT_ROWS.map(selectRow),
            ...ROUTE_ROWS.map(routeRow),
            roundTrip("roundtrip-default", "config1", "world"),
            roundTrip("roundtrip-env", "config-env", "env-world")
          ),
        ]);
        const ids = [
          ...ROWS.map((r) => r.id),
          ...ROUTE_ROWS.map((r) => "route-" + r.id),
          "roundtrip-default",
          "roundtrip-env",
        ];
        for (const id of ids) {
          await nr.inject("inj-" + id);
        }
        for (const id of ids) {
          results.set(id, await dbg("dbg-" + id));
        }
      } catch (err) {
        client?.disconnect();
        client1?.disconnect();
        await nr.stop();
        throw err;
      }
    },
    { timeout: 60_000 }
  );

  after(async () => {
    try {
      await wipe();
    } finally {
      try {
        client.disconnect();
        client1.disconnect();
      } finally {
        try {
          await nr.stop();
        } finally {
          if (originalEnv === undefined) {
            delete process.env[ENV_NAME];
          } else {
            process.env[ENV_NAME] = originalEnv;
          }
        }
      }
    }
  });

  for (const row of ROWS) {
    it(row.id, async () => {
      const rec = results.get(row.id);
      if (row.error) {
        assert.match(rec.data.msg.error.message, row.error);
      } else {
        assert.equal(rec.data.msg.error, undefined);
        await row.verify(client, P + row.id, rec);
      }
    });
  }

  it("block mode uses a dedicated connection; shared nodes use one connection", () => {
    const id = (name) => results.get(name).data.msg.payload;
    assert.equal(id("cid-shared-a"), id("cid-shared-b"));
    assert.notEqual(id("cid-block-a"), id("cid-shared-a"));
    assert.notEqual(id("cid-block-a"), id("cid-block-b"));
  });

  it("round trips SET, GET and DEL with options from the config and from an env variable", async () => {
    for (const [id, value] of [
      ["roundtrip-default", "world"],
      ["roundtrip-env", "env-world"],
    ]) {
      const msg = results.get(id).data.msg;
      assert.equal(msg.error, undefined);
      assert.equal(msg.got, value);
      assert.equal(msg.payload, 1);
      assert.equal(await client.get(P + id), null);
    }
  });

  // S4: one table for the connection-pool identity of every node type.
  for (const row of ROUTE_ROWS) {
    it(`routes ${row.type} to its own config's DB (names ${row.names.join("/")})`, async () => {
      const key = P + "route:" + row.id;
      assert.equal(results.get("route-" + row.id).data.msg.error, undefined);
      const read = (c) => (row.type === "out" ? c.lrange(key, 0, -1) : c.get(key));
      const want = row.type === "out" ? ["valueB"] : "valueB";
      const none = row.type === "out" ? [] : null;
      eq(await read(client1), want);
      eq(await read(client), none);
    });
  }

  for (const row of SELECT_ROWS) {
    it(
      row.block
        ? "does not warn about SELECT in Block mode"
        : `warns one time per node when a shared-connection redis-command sends ${row.command}`,
      async () => {
        const cursor = nr.mark();
        const seen = [];
        for (let i = 0; i < 2; i++) {
          await nr.inject("inj-" + row.id);
          const rec = await dbg("dbg-" + row.id, cursor);
          assert.equal(rec.data.msg.payload, "OK");
        }
        // Log lines are one ordered stream: [warning,] sentinel 1, sentinel 2.
        let after = cursor;
        while (seen.filter((s) => s === "sentinel").length < 2) {
          const hit = await nr.waitFor(
            "log",
            (l) => SELECT_WARNING.test(l) || l.includes("T4-SENTINEL:" + row.id),
            { after }
          );
          after = hit.seq;
          seen.push(SELECT_WARNING.test(hit.data) ? "warning" : "sentinel");
        }
        eq(seen, row.block ? ["sentinel", "sentinel"] : ["warning", "sentinel", "sentinel"]);
      }
    );
  }
});
