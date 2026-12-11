"use strict";

// redis-command argument and reply SHAPES on the real Node-RED harness: one deploy, one
// inject -> redis-command -> check -> debug chain per table row (the old per-family string, list,
// hash, set, sorted-set, hyperloglog, bit and geo specs mostly checked Redis itself). Each row is
// one argument shape or reply shape that redis.js / lib/args.js produces, or one command that the
// node dispatches specially. Exact reply shapes are asserted inside the flow (the Debug node
// re-encodes values). Rows for commands the server lacks (Valkey, older Redis) are skipped.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { directRedis, redisConfigNode } = require("./helpers/deployment");
const { isCommandSupported } = require("./helpers/capability");
const { catchNode, check, debug, flow, inject } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const PREFIX = "test:t4:matrix:";
const K = (id) => PREFIX + id;

// Inside the check body: `same(actual, expected)` compares recursively, element by element.
const PRELUDE = `
const same = (a, e) => {
  if (Array.isArray(e)) {
    assert.ok(Array.isArray(a), "not an array: " + JSON.stringify(a));
    assert.strictEqual(a.length, e.length, "length of " + JSON.stringify(a));
    e.forEach((v, i) => same(a[i], v));
  } else {
    assert.strictEqual(a, e);
  }
};`;

// Row fields: id, cmd (saved command), topic (node topic), params (node Params JSON text), block,
// payload / msgTopic (injected; a function gets the row key), setup(client, k), expect (JS source
// of the check body; k is the row key), error (the row ends in a Catch node), verify(client, k),
// requires (command that the server must know), steps (extra redis-command nodes after the first,
// each { cmd, js } with js preparing msg for that step).
const ROWS = [
  // ---- argument shapes
  {
    id: "arg-scalar",
    cmd: "SET",
    msgTopic: K("arg-scalar"),
    payload: "v",
    expect: `same(msg.payload, "OK");`,
    verify: async (c, k) => assert.equal(await c.get(k), "v"),
  },
  {
    id: "arg-array",
    cmd: "SET",
    payload: (k) => [k, "v"],
    expect: `same(msg.payload, "OK");`,
    verify: async (c, k) => assert.equal(await c.get(k), "v"),
  },
  {
    id: "arg-array-topic",
    cmd: "RPUSH",
    msgTopic: K("arg-array-topic"),
    payload: ["a", "b", "c"],
    expect: `same(msg.payload, 3);`,
  },
  {
    id: "arg-object-hset",
    cmd: "HSET",
    msgTopic: K("arg-object-hset"),
    payload: { f1: "v1", f2: "v2" },
    expect: `same(msg.payload, 2);`,
    verify: async (c, k) => assert.deepEqual(await c.hgetall(k), { f1: "v1", f2: "v2" }),
  },
  {
    id: "arg-object-hmset-lower",
    cmd: "hmset",
    msgTopic: K("arg-object-hmset-lower"),
    payload: { f1: "v1", f2: "v2" },
    expect: `same(msg.payload, "OK");`,
    verify: async (c, k) => assert.deepEqual(await c.hmget(k, "f1", "f2"), ["v1", "v2"]),
  },
  {
    id: "arg-object-mset",
    cmd: "MSET",
    payload: (k) => ({ [k]: "1", [k + ":b"]: "2" }),
    expect: `same(msg.payload, "OK");`,
    verify: async (c, k) => assert.deepEqual(await c.mget(k, k + ":b"), ["1", "2"]),
  },
  {
    id: "arg-object-msetnx",
    cmd: "MSETNX",
    payload: (k) => ({ [k]: "1", [k + ":b"]: "2" }),
    expect: `same(msg.payload, 1);`,
  },
  {
    id: "arg-topic-only",
    cmd: "GET",
    msgTopic: K("arg-topic-only"),
    setup: (c, k) => c.set(k, "v"),
    expect: `same(msg.payload, "v");`,
  },
  {
    id: "arg-node-topic",
    cmd: "GET",
    topic: K("arg-node-topic"),
    msgTopic: "", // an empty msg.topic falls back to the node topic
    setup: (c, k) => c.set(k, "v"),
    expect: `same(msg.payload, "v");`,
  },
  {
    id: "arg-msg-topic-wins",
    cmd: "GET",
    topic: K("arg-msg-topic-wins:wrong"),
    msgTopic: K("arg-msg-topic-wins"),
    setup: (c, k) => c.set(k, "v"),
    expect: `same(msg.payload, "v");`,
  },
  {
    id: "arg-params-scalar",
    cmd: "SET",
    topic: K("arg-params-scalar"),
    params: '"pv"',
    expect: `same(msg.payload, "OK");`,
    verify: async (c, k) => assert.equal(await c.get(k), "pv"),
  },
  {
    id: "arg-params-array",
    cmd: "RPUSH",
    topic: K("arg-params-array"),
    params: '["a","b"]',
    expect: `same(msg.payload, 2);`,
  },
  {
    id: "arg-params-object",
    cmd: "HSET",
    topic: K("arg-params-object"),
    params: '{"f":"v"}',
    expect: `same(msg.payload, 1);`,
  },
  {
    id: "arg-params-null-and-null-reply",
    cmd: "GET",
    topic: K("arg-params-null"), // Params "null" sends no argument; the missing key replies null
    params: "null",
    expect: `same(msg.payload, null);`,
  },
  {
    id: "arg-payload-null-uses-params",
    cmd: "SET",
    topic: K("arg-payload-null-uses-params"),
    params: '"x"',
    payload: null,
    expect: `same(msg.payload, "OK");`,
    verify: async (c, k) => assert.equal(await c.get(k), "x"),
  },
  {
    id: "arg-payload-over-params",
    cmd: "SET",
    topic: K("arg-payload-over-params"),
    params: '"x"',
    payload: "y",
    expect: `same(msg.payload, "OK");`,
    verify: async (c, k) => assert.equal(await c.get(k), "y"),
  },
  ...[
    ["zero", 0, "0"],
    ["empty", "", ""],
    ["false", false, "false"],
  ].map(([name, payload, stored]) => ({
    id: "arg-falsy-" + name,
    cmd: "SET",
    msgTopic: K("arg-falsy-" + name),
    payload,
    expect: `same(msg.payload, "OK");`,
    verify: async (c, k) => assert.equal(await c.get(k), stored),
  })),
  { id: "arg-empty-array", cmd: "PING", payload: [], expect: `same(msg.payload, "PONG");` },
  { id: "arg-empty-object", cmd: "PING", payload: {}, expect: `same(msg.payload, "PONG");` },
  {
    id: "arg-bad-params-ignored-by-payload",
    cmd: "GET",
    params: "{bad",
    payload: (k) => [k],
    setup: (c, k) => c.set(k, "v"),
    expect: `same(msg.payload, "v");`,
  },
  {
    id: "err-bad-params",
    cmd: "GET",
    topic: K("err-bad-params"),
    params: "{bad",
    error: true,
    expect: `assert.match(msg.error.message, /Params is not valid JSON/);`,
  },
  {
    id: "err-wrongtype",
    cmd: "LPUSH",
    msgTopic: K("err-wrongtype"),
    payload: "a",
    setup: (c, k) => c.set(k, "s"),
    error: true,
    expect: `assert.match(msg.error.message, /WRONGTYPE/);`,
  },
  {
    id: "err-arity",
    cmd: "GET",
    payload: (k) => [k, k],
    error: true,
    expect: `assert.match(msg.error.message, /wrong number of arguments/i);`,
  },
  {
    id: "block-blpop",
    cmd: "BLPOP",
    block: true,
    payload: (k) => [k, "1"],
    setup: (c, k) => c.rpush(k, "v"),
    expect: `same(msg.payload, [k, "v"]);`,
  },

  // ---- reply shapes: scalars, flat and nested arrays, RESP3 types mapped by ioredis
  {
    id: "rep-array",
    cmd: "LRANGE",
    payload: (k) => [k, "0", "-1"],
    setup: (c, k) => c.rpush(k, "a", "b"),
    expect: `same(msg.payload, ["a", "b"]);`,
  },
  {
    id: "rep-set-to-array",
    cmd: "SMEMBERS",
    msgTopic: K("rep-set-to-array"),
    setup: (c, k) => c.sadd(k, "a", "b"),
    expect: `assert.ok(Array.isArray(msg.payload)); same(msg.payload.slice().sort(), ["a", "b"]);`,
  },
  {
    id: "rep-hgetall-flat",
    cmd: "HGETALL",
    msgTopic: K("rep-hgetall-flat"),
    setup: (c, k) => c.hset(k, "f1", "v1", "f2", "v2"),
    expect: `same(msg.payload, ["f1", "v1", "f2", "v2"]);`,
  },
  {
    id: "rep-double-zscore",
    cmd: "ZSCORE",
    payload: (k) => [k, "a"],
    setup: (c, k) => c.zadd(k, 1.5, "a"),
    expect: `same(msg.payload, "1.5");`,
  },
  {
    id: "rep-double-zincrby",
    cmd: "ZINCRBY",
    payload: (k) => [k, "2", "a"],
    setup: (c, k) => c.zadd(k, 1.5, "a"),
    expect: `same(msg.payload, "3.5");`,
  },
  {
    id: "rep-zmscore-null-element",
    cmd: "ZMSCORE",
    payload: (k) => [k, "a", "nope"],
    setup: (c, k) => c.zadd(k, 1, "a"),
    expect: `same(msg.payload, ["1", null]);`,
  },
  {
    id: "rep-bulk-float",
    cmd: "INCRBYFLOAT",
    payload: (k) => [k, "1.5"],
    expect: `same(msg.payload, "1.5");`,
  },
  {
    id: "rep-nested-lmpop",
    cmd: "LMPOP",
    payload: (k) => ["1", k, "LEFT"],
    setup: (c, k) => c.rpush(k, "a", "b"),
    expect: `same(msg.payload, [k, ["a"]]);`,
  },
  {
    id: "rep-nested-zmpop",
    cmd: "ZMPOP",
    payload: (k) => ["1", k, "MIN"],
    setup: (c, k) => c.zadd(k, 1, "a", 2, "b"),
    expect: `same(msg.payload, [k, [["a", "1"]]]);`,
  },
  {
    id: "rep-bzpopmin-flat",
    cmd: "BZPOPMIN",
    block: true,
    payload: (k) => [k, "1"],
    setup: (c, k) => c.zadd(k, 1, "a"),
    expect: `same(msg.payload, [k, "a", "1"]);`,
  },
  {
    id: "rep-sscan",
    cmd: "SSCAN",
    payload: (k) => [k, "0"],
    setup: (c, k) => c.sadd(k, "a"),
    expect: `same(msg.payload, ["0", ["a"]]);`,
  },
  {
    id: "rep-hscan",
    cmd: "HSCAN",
    payload: (k) => [k, "0"],
    setup: (c, k) => c.hset(k, "f", "v"),
    expect: `same(msg.payload, ["0", ["f", "v"]]);`,
  },
  {
    id: "rep-zscan",
    cmd: "ZSCAN",
    payload: (k) => [k, "0"],
    setup: (c, k) => c.zadd(k, 1, "a"),
    expect: `same(msg.payload, ["0", ["a", "1"]]);`,
  },
  {
    id: "rep-bitfield-ints",
    cmd: "BITFIELD",
    payload: (k) => [k, "SET", "u8", "0", "255", "GET", "u8", "0"],
    expect: `same(msg.payload, [0, 255]);`,
  },
  {
    id: "rep-lcs-idx-map",
    cmd: "LCS",
    payload: (k) => [k, k + ":b", "IDX", "MINMATCHLEN", "4"],
    setup: (c, k) => c.mset(k, "ohmytext", k + ":b", "mynewtext"),
    // the RESP3 map under legacy mapping: [key, value, key, value, ...]
    expect: `same(msg.payload, ["matches", [[[4, 7], [5, 8]]], "len", 6]);`,
  },
  {
    id: "rep-geopos-nested",
    cmd: "GEOPOS",
    payload: (k) => [k, "a", "nope"],
    setup: (c, k) => c.geoadd(k, 13.361389, 38.115556, "a"),
    expect: `assert.strictEqual(msg.payload.length, 2);
      assert.strictEqual(msg.payload[0].length, 2);
      assert.ok(Math.abs(Number(msg.payload[0][0]) - 13.361389) < 1e-4);
      assert.strictEqual(msg.payload[1], null);`,
  },
  {
    id: "rep-geosearch-withdist",
    cmd: "GEOSEARCH",
    payload: (k) => [k, "FROMLONLAT", "13.361389", "38.115556", "BYRADIUS", "10", "km", "WITHDIST"],
    setup: (c, k) => c.geoadd(k, 13.361389, 38.115556, "a"),
    expect: `assert.strictEqual(msg.payload.length, 1);
      assert.strictEqual(msg.payload[0][0], "a");
      assert.ok(Math.abs(Number(msg.payload[0][1])) < 0.001);`,
  },
  {
    id: "rep-geodist-string",
    cmd: "GEODIST",
    payload: (k) => [k, "a", "b", "km"],
    setup: (c, k) => c.geoadd(k, 13.361389, 38.115556, "a", 15.087269, 37.502669, "b"),
    expect: `assert.strictEqual(typeof msg.payload, "string");
      assert.ok(Math.abs(Number(msg.payload) - 166.2742) < 0.01);`,
  },

  // ---- lowercase dispatch set: ioredis reply transforms keyed on the lowercase name
  ...[
    ["ZRANGE", (k) => [k, "0", "-1", "WITHSCORES"], ["a", "1", "b", "2"]],
    ["ZRANGEBYSCORE", (k) => [k, "-inf", "+inf", "WITHSCORES"], ["a", "1", "b", "2"]],
    ["ZREVRANGE", (k) => [k, "0", "-1", "WITHSCORES"], ["b", "2", "a", "1"]],
    ["ZREVRANGEBYSCORE", (k) => [k, "+inf", "-inf", "WITHSCORES"], ["b", "2", "a", "1"]],
    ["ZPOPMIN", (k) => [k, "2"], ["a", "1", "b", "2"]],
    ["ZPOPMAX", (k) => [k, "2"], ["b", "2", "a", "1"]],
    ["ZUNION", (k) => ["2", k, k, "WITHSCORES"], ["a", "2", "b", "4"]],
    ["ZINTER", (k) => ["2", k, k, "WITHSCORES"], ["a", "2", "b", "4"]],
    ["ZDIFF", (k) => ["2", k, k + ":none", "WITHSCORES"], ["a", "1", "b", "2"]],
  ].map(([cmd, payload, expected]) => ({
    id: "dispatch-" + cmd.toLowerCase(),
    cmd,
    payload,
    setup: (c, k) => c.zadd(k, 1, "a", 2, "b"),
    expect: `same(msg.payload, ${JSON.stringify(expected)});`,
  })),
  {
    id: "dispatch-zrandmember",
    cmd: "ZRANDMEMBER",
    payload: (k) => [k, "1", "WITHSCORES"],
    setup: (c, k) => c.zadd(k, 1, "a"),
    expect: `same(msg.payload, ["a", "1"]);`,
  },
  {
    id: "dispatch-hrandfield",
    cmd: "HRANDFIELD",
    payload: (k) => [k, "1", "WITHVALUES"],
    setup: (c, k) => c.hset(k, "f", "v"),
    expect: `same(msg.payload, ["f", "v"]);`,
  },

  // ---- Redis 8.x families (rows self-skip where the command is unknown)
  {
    id: "r8-hsetex",
    cmd: "HSETEX",
    requires: "HSETEX",
    payload: (k) => [k, "EX", "100", "FIELDS", "1", "f", "v"],
    expect: `same(msg.payload, 1);`,
  },
  {
    id: "r8-hgetex",
    cmd: "HGETEX",
    requires: "HGETEX",
    payload: (k) => [k, "PERSIST", "FIELDS", "2", "f1", "none"],
    setup: (c, k) => c.hset(k, "f1", "v1"),
    expect: `same(msg.payload, ["v1", null]);`,
  },
  {
    id: "r8-hgetdel",
    cmd: "HGETDEL",
    requires: "HGETDEL",
    payload: (k) => [k, "FIELDS", "1", "f1"],
    setup: (c, k) => c.hset(k, "f1", "v1"),
    expect: `same(msg.payload, ["v1"]);`,
    verify: async (c, k) => assert.equal(await c.exists(k), 0),
  },
  {
    id: "r8-hexpire-ints",
    cmd: "HEXPIRE",
    requires: "HEXPIRE",
    payload: (k) => [k, "100", "FIELDS", "2", "f1", "none"],
    setup: (c, k) => c.hset(k, "f1", "v1"),
    expect: `same(msg.payload, [1, -2]);`,
  },
  {
    id: "r8-sunioncard",
    cmd: "SUNIONCARD",
    requires: "SUNIONCARD",
    payload: (k) => ["2", k, k + ":b", "LIMIT", "2"],
    setup: async (c, k) => {
      await c.sadd(k, "a", "b", "c");
      await c.sadd(k + ":b", "c", "d");
    },
    expect: `same(msg.payload, 2);`,
  },
  {
    id: "r8-lmovem",
    cmd: "LMOVEM",
    requires: "LMOVEM",
    payload: (k) => [k, k + ":dst", "LEFT", "RIGHT", "COUNT", "3", "BULK"],
    setup: (c, k) => c.rpush(k, "a", "b", "c"),
    expect: `same(msg.payload, ["a", "b", "c"]);`,
  },
  {
    id: "r8-blmovem-block",
    cmd: "BLMOVEM",
    requires: "BLMOVEM",
    block: true,
    payload: (k) => [k, k + ":dst", "LEFT", "RIGHT", "1", "COUNT", "2", "BULK"],
    setup: (c, k) => c.rpush(k, "x", "y", "z"),
    expect: `same(msg.payload, ["x", "y"]);`,
  },
  {
    // PREPARE and SET must share a connection (both are non-block, so they pool); HGETALL keeps
    // the flat-array contract and the binary-safe value survives.
    id: "r8-himport-shared-connection",
    cmd: "HIMPORT",
    requires: "HIMPORT",
    payload: (k) => ["PREPARE", k + ":fs", "f1", "f2", "f3"],
    steps: [
      {
        cmd: "HIMPORT",
        js: (k) =>
          `msg.payload = ["SET", "${k}", "${k}:fs", "v1", "v2", Buffer.from([0, 1, 2, 255])];`,
      },
      { cmd: "HGETALL", js: (k) => `msg.topic = "${k}"; msg.payload = [];` },
    ],
    expect: `same(msg.payload, ["f1", "v1", "f2", "v2", "f3", Buffer.from([0, 1, 2, 255]).toString()]);`,
    verify: async (c, k) =>
      assert.deepEqual(await c.hgetBuffer(k, "f3"), Buffer.from([0, 1, 2, 255])),
  },
];

function rowNodes(row, k) {
  const id = row.id;
  const val = (x) => (typeof x === "function" ? x(k) : x);
  const cmdNode = (nid, cmd, wires, extra) => ({
    id: nid,
    type: "redis-command",
    server: "config1",
    command: cmd,
    name: cmd,
    topic: extra.topic ?? "",
    params: extra.params ?? "[]",
    block: extra.block ?? false,
    wires: [wires],
  });
  const nodes = [];
  const chain = [{ nid: "n-" + id, cmd: row.cmd, first: true }];
  (row.steps || []).forEach((s, i) =>
    chain.push({ nid: `n-${id}-${i + 1}`, cmd: s.cmd, js: s.js(k), fn: `fn-${id}-${i + 1}` })
  );
  nodes.push(inject("inj-" + id, val(row.payload), [chain[0].nid], val(row.msgTopic)));
  chain.forEach((s, i) => {
    const next = chain[i + 1];
    const wires = next ? [next.fn] : ["chk-" + id];
    nodes.push(
      cmdNode(
        s.nid,
        s.cmd,
        wires,
        s.first ? { topic: val(row.topic), params: row.params, block: row.block } : {}
      )
    );
    if (next) {
      nodes.push({
        id: next.fn,
        type: "function",
        outputs: 1,
        func: next.js + "\nreturn msg;",
        wires: [[next.nid]],
      });
    }
  });
  // Both the reply and a caught error reach the check, so a wrong outcome fails at once.
  const outcome = row.error
    ? 'assert.ok(msg.error, "expected an error, got " + JSON.stringify(msg.payload));'
    : 'assert.ok(!msg.error, "unexpected error: " + msg.error?.message);';
  const body = `${PRELUDE}\n${outcome}\nconst k = ${JSON.stringify(k)};\n${row.expect}`;
  nodes.push(
    catchNode(
      "catch-" + id,
      chain.map((s) => s.nid),
      ["chk-" + id]
    )
  );
  nodes.push(check("chk-" + id, body, ["dbg-" + id]), debug("dbg-" + id));
  return nodes;
}

describe("redis-command argument and reply shapes", () => {
  let nr;
  let client;
  const results = new Map(); // row id -> the check's { ok, detail }, or "skipped"

  before(async () => {
    client = directRedis({ commandTimeout: 10_000 });
    try {
      const live = [];
      for (const row of ROWS) {
        if (row.requires && !(await isCommandSupported(row.requires))) {
          results.set(row.id, "skipped");
        } else {
          live.push(row);
        }
      }
      const keys = await client.keys(PREFIX + "*");
      if (keys.length > 0) {
        await client.del(keys);
      }
      for (const row of live) {
        await row.setup?.(client, K(row.id));
      }
      nr = await startNodeRed();
      await nr.deploy([
        redisConfigNode("config1", "Local"),
        ...flow(live.flatMap((r) => rowNodes(r, K(r.id)))),
      ]);
      const cursor = nr.mark();
      for (const row of live) {
        await nr.inject("inj-" + row.id);
      }
      for (const row of live) {
        const hit = await nr.waitFor("debug", (d) => d.id === "dbg-" + row.id, {
          after: cursor,
          ms: 10_000,
        });
        results.set(row.id, hit.data.msg.payload);
      }
    } catch (err) {
      await after_();
      throw err;
    }
  });

  async function after_() {
    try {
      const keys = await client?.keys(PREFIX + "*");
      if (keys?.length > 0) {
        await client.del(keys);
      }
    } finally {
      try {
        client?.disconnect();
      } finally {
        await nr?.stop();
      }
    }
  }
  after(after_);

  for (const row of ROWS) {
    it(row.id, async (t) => {
      const res = results.get(row.id);
      if (res === "skipped") {
        t.skip("server lacks " + row.requires);
        return;
      }
      assert.deepEqual(res, { ok: true }, res?.detail);
      await row.verify?.(client, K(row.id));
    });
  }
});
