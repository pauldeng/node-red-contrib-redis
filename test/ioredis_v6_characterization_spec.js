"use strict";

// Characterization tests for reply shapes that ioredis v6 gates behind case-sensitive
// command-name lookups (Command.setReplyTransformer keys on the literal registered name,
// e.g. "xread", never "XREAD"). redis-command dispatches whatever case is saved on the node
// — the editor now suggests uppercase — so these commands would bypass ioredis's reply
// legacy-shape mapping without the dispatch layer normalizing their case first (see
// CASE_SENSITIVE_TRANSFORM_COMMANDS / dispatchCommandName in redis.js).
//
// These tests pin the (ioredis v6, RESP3, legacy reply mapping) reply shapes for HRANDFIELD
// WITHVALUES, VSIM WITHSCORES, XREAD, XREADGROUP, and the ten ioredis "sorted-set pair"
// commands (zdiff/zinter/zpopmax/zpopmin/zunion/zrandmember/zrange/zrangebyscore/zrevrange/
// zrevrangebyscore), verified to match the pre-upgrade ioredis v5/RESP2 shapes.
// See docs/superpowers/specs/2026-08-08-ioredis-v6-resp3-unix-socket-release-plan.md.

const { describe, it, before, after } = require("node:test");
const { on, once } = require("node:events");
const helper = require("node-red-node-test-helper");
const redisNode = require("../redis.js");
const { cleanupKeys } = require("./helpers/cleanup");
const { directRedis, redisConfigNode } = require("./helpers/deployment");
const { commandNode, helperNode, invoke, load } = require("./helpers/topology");

helper.init(require.resolve("node-red"));

const CONFIG = redisConfigNode("config1", "Local");

// Looser-than-exact-order assertion: confirms the reply is the legacy FLAT [member, score,
// member, score, ...] array (not RESP3's nested [[member, score], ...] pairs) and that it
// carries the right member->value data, without depending on Redis's tie-break ordering.
function assertFlatPairsContain(result, expectedEntries, compare) {
  result.should.be.an.Array();
  result.length.should.equal(expectedEntries.length * 2);
  const actual = {};
  for (let i = 0; i < result.length; i += 2) {
    actual[result[i]] = result[i + 1];
  }
  expectedEntries.forEach(([member, value]) => {
    actual.should.have.property(member);
    compare(actual[member], value);
  });
}

function equalString(actual, expected) {
  actual.should.equal(expected);
}

function approximatelyEqualScore(actual, expected) {
  actual.should.be.a.String();
  parseFloat(actual).should.be.approximately(parseFloat(expected), 0.0001);
}

const SORTED_SET_PAIR_CASES = [
  {
    id: "zrange",
    command: "ZRANGE",
    setup: (client, key) => client.call("ZADD", key, "1", "a", "2", "b"),
    args: (key) => [key, "0", "-1", "WITHSCORES"],
    expected: [
      ["a", "1"],
      ["b", "2"],
    ],
  },
  {
    id: "zrangebyscore",
    command: "ZRANGEBYSCORE",
    setup: (client, key) => client.call("ZADD", key, "1", "a", "2", "b"),
    args: (key) => [key, "-inf", "+inf", "WITHSCORES"],
    expected: [
      ["a", "1"],
      ["b", "2"],
    ],
  },
  {
    id: "zrevrange",
    command: "ZREVRANGE",
    setup: (client, key) => client.call("ZADD", key, "1", "a", "2", "b"),
    args: (key) => [key, "0", "-1", "WITHSCORES"],
    expected: [
      ["a", "1"],
      ["b", "2"],
    ],
  },
  {
    id: "zrevrangebyscore",
    command: "ZREVRANGEBYSCORE",
    setup: (client, key) => client.call("ZADD", key, "1", "a", "2", "b"),
    args: (key) => [key, "+inf", "-inf", "WITHSCORES"],
    expected: [
      ["a", "1"],
      ["b", "2"],
    ],
  },
  {
    id: "zrandmember",
    command: "ZRANDMEMBER",
    setup: (client, key) => client.call("ZADD", key, "1", "a", "2", "b"),
    args: (key) => [key, "2", "WITHSCORES"],
    expected: [
      ["a", "1"],
      ["b", "2"],
    ],
  },
  {
    id: "zpopmin",
    command: "ZPOPMIN",
    setup: (client, key) => client.call("ZADD", key, "1", "a", "2", "b"),
    args: (key) => [key, "2"],
    expected: [
      ["a", "1"],
      ["b", "2"],
    ],
  },
  {
    id: "zpopmax",
    command: "ZPOPMAX",
    setup: (client, key) => client.call("ZADD", key, "1", "a", "2", "b"),
    args: (key) => [key, "2"],
    expected: [
      ["a", "1"],
      ["b", "2"],
    ],
  },
  {
    id: "zdiff",
    command: "ZDIFF",
    setup: async (client, key) => {
      await client.call("ZADD", key + ":1", "1", "a", "2", "b");
      await client.call("ZADD", key + ":2", "5", "b");
    },
    args: (key) => ["2", key + ":1", key + ":2", "WITHSCORES"],
    expected: [["a", "1"]],
  },
  {
    id: "zinter",
    command: "ZINTER",
    setup: async (client, key) => {
      await client.call("ZADD", key + ":1", "1", "a", "2", "b");
      await client.call("ZADD", key + ":2", "5", "b", "6", "c");
    },
    args: (key) => ["2", key + ":1", key + ":2", "WITHSCORES"],
    expected: [["b", "7"]],
  },
  {
    id: "zunion",
    command: "ZUNION",
    setup: async (client, key) => {
      await client.call("ZADD", key + ":1", "1", "a", "2", "b");
      await client.call("ZADD", key + ":2", "5", "b", "6", "c");
    },
    args: (key) => ["2", key + ":1", key + ":2", "WITHSCORES"],
    expected: [
      ["a", "1"],
      ["b", "7"],
      ["c", "6"],
    ],
  },
];

function buildFlow() {
  const flow = [CONFIG];
  const fixedNodes = [
    ["hrandfield", "HRANDFIELD"],
    ["vsim", "VSIM"],
    ["xread", "XREAD"],
    ["xreadgroup", "XREADGROUP"],
  ];
  fixedNodes.forEach(([id, command]) => {
    flow.push(commandNode(id, command), helperNode(id));
  });
  SORTED_SET_PAIR_CASES.forEach((c) => {
    flow.push(commandNode(c.id, c.command), helperNode(c.id));
  });
  return flow;
}

describe("ioredis v6 case-sensitive reply transform characterization", () => {
  let vectorSetsSupported;
  let probe;

  before(async function () {
    await new Promise((resolve, reject) =>
      helper.startServer((err) => (err ? reject(err) : resolve()))
    );
    probe = directRedis();
    const info = await probe.call("COMMAND", "INFO", "VADD");
    vectorSetsSupported = info[0] !== null;
    await load(helper, redisNode, buildFlow());
  });

  after(async function () {
    probe.disconnect();
    await helper.unload();
    await helper.stopServer();
    await new Promise((resolve, reject) =>
      cleanupKeys("test:v6char:*", (err) => (err ? reject(err) : resolve()))
    );
  });

  it(
    "HRANDFIELD WITHVALUES returns the legacy flat [field, value, ...] array",
    { timeout: 8000 },
    async function () {
      const key = "test:v6char:hash";
      await probe.call("HSET", key, "f1", "v1", "f2", "v2");
      const result = await invoke(helper, "hrandfield", { payload: [key, "2", "WITHVALUES"] });
      assertFlatPairsContain(
        result,
        [
          ["f1", "v1"],
          ["f2", "v2"],
        ],
        equalString
      );
    }
  );

  it(
    "VSIM WITHSCORES returns the legacy flat [member, score, ...] array",
    { timeout: 8000 },
    async function (t) {
      if (!vectorSetsSupported) {
        t.skip();
        return;
      }
      const key = "test:v6char:vectorset";
      await probe.call("VADD", key, "VALUES", "3", "1", "2", "3", "elem1");
      const result = await invoke(helper, "vsim", {
        payload: [key, "VALUES", "3", "1", "2", "3", "WITHSCORES"],
      });
      result.should.be.an.Array();
      result.length.should.equal(2);
      result[0].should.equal("elem1");
      result[1].should.be.a.String();
      parseFloat(result[1]).should.be.approximately(1, 0.001);
    }
  );

  it(
    "XREAD returns the legacy nested [[stream, [[id, fields]]]] shape",
    { timeout: 8000 },
    async function () {
      const key = "test:v6char:stream:xread";
      await probe.call("XADD", key, "*", "f1", "v1");
      const result = await invoke(helper, "xread", {
        payload: ["COUNT", "10", "STREAMS", key, "0"],
      });
      result.should.be.an.Array();
      result.length.should.equal(1);
      result[0][0].should.equal(key);
      result[0][1].should.be.an.Array();
      result[0][1][0][1].should.eql(["f1", "v1"]);
    }
  );

  it(
    "XREADGROUP returns the legacy nested [[stream, [[id, fields]]]] shape",
    { timeout: 8000 },
    async function () {
      const key = "test:v6char:stream:xreadgroup";
      await probe.call("XADD", key, "*", "f1", "v1");
      await probe.call("XGROUP", "CREATE", key, "v6chargrp", "0");
      const result = await invoke(helper, "xreadgroup", {
        payload: ["GROUP", "v6chargrp", "cons1", "COUNT", "10", "STREAMS", key, ">"],
      });
      result.should.be.an.Array();
      result.length.should.equal(1);
      result[0][0].should.equal(key);
      result[0][1][0][1].should.eql(["f1", "v1"]);
    }
  );

  SORTED_SET_PAIR_CASES.forEach((c) => {
    it(
      `${c.command} keeps the legacy flat [member, score, ...] array`,
      { timeout: 8000 },
      async function () {
        const key = "test:v6char:zset:" + c.id;
        await c.setup(probe, key);
        const result = await invoke(helper, c.id, { payload: c.args(key) });
        assertFlatPairsContain(result, c.expected, approximatelyEqualScore);
      }
    );
  });
});

// ioredis 6.1.1 pins for numeric precision (P3), reply shapes under each reply mapping (P8) and
// SELECT/reconnect behaviour (P5). They document what the shipped version does today, including
// known upstream issues, so an ioredis upgrade that changes any of them is noticed here.
describe("ioredis 6.1 numeric precision, reply shapes and SELECT/reconnect", () => {
  const clients = [];
  let admin;

  const deadline = () => ({ signal: AbortSignal.timeout(8000) });

  async function connect(overrides = {}) {
    const client = directRedis(overrides);
    client.on("error", () => {});
    clients.push(client);
    if (client.status !== "ready") {
      await once(client, "ready", deadline());
    }
    return client;
  }

  async function currentDb(client) {
    const info = await client.call("CLIENT", "INFO");
    return /db=(\d+)/.exec(info)[1];
  }

  // Kills the client's connection from the admin client and waits for the reconnect `event`.
  async function killAndWait(client, event) {
    const id = await client.call("CLIENT", "ID");
    const events = on(client, event, deadline());
    await admin.call("CLIENT", "KILL", "ID", String(id));
    for await (const args of events) {
      return args;
    }
  }

  before(async () => {
    admin = await connect();
  });

  after(async () => {
    clients.forEach((client) => client.disconnect());
  });

  describe("P3 numeric precision", () => {
    it("INCRBY returns an exact number up to 2^53-1 and a rounded one beyond", async () => {
      const client = await connect();
      const key = "test:v6char:p3:incr";
      await client.set(key, "9007199254740990");
      (await client.incrby(key, 1)).should.equal(9007199254740991);
      await client.set(key, "9007199254740992");
      const lossy = await client.incrby(key, 1);
      lossy.should.be.a.Number();
      lossy.should.equal(9007199254740992); // true value is ...993
      (await client.get(key)).should.equal("9007199254740993");
      await client.set(key, "9007199254740992");
      (await client.call("INCRBY", key, 1)).should.equal(9007199254740992);
      await client.del(key);
    });

    it("stringNumbers: true returns integers beyond 2^53 exactly as strings", async () => {
      const client = await connect({ stringNumbers: true });
      const key = "test:v6char:p3:incr:string";
      await client.set(key, "9007199254740992");
      (await client.incrby(key, 1)).should.equal("9007199254740993");
      (await client.call("INCRBY", key, 1)).should.equal("9007199254740994");
      await client.del(key);
    });

    it("sorted-set scores stay strings under RESP3 legacy mapping", async () => {
      const client = await connect();
      const key = "test:v6char:p3:zset";
      await client.zadd(key, 0.1, "a");
      (await client.zscore(key, "a")).should.equal("0.1");
      (await client.zincrby(key, 0.2, "a")).should.equal("0.30000000000000004");
      (await client.call("ZSCORE", key, "a")).should.equal("0.30000000000000004");
      await client.del(key);
    });

    it("uppercase call(HGETALL) returns the flat field/value array", async () => {
      const client = await connect();
      const key = "test:v6char:p3:hash";
      await client.hset(key, "f1", "v1", "f2", "v2");
      (await client.call("HGETALL", key)).should.eql(["f1", "v1", "f2", "v2"]);
      await client.del(key);
    });
  });

  describe("P8 uppercase call() reply shapes per mapping", () => {
    const MAPPINGS = {
      legacy: {
        options: {},
        zrange: ["a", "1", "b", "2"],
        hrandfield: ["f1", "v1", "f2", "v2"],
        stream: (key, id) => [[key, [[id, ["f", "v"]]]]],
      },
      resp3: {
        options: { replyMapping: "resp3" },
        zrange: [
          ["a", 1],
          ["b", 2],
        ],
        hrandfield: [
          ["f1", "v1"],
          ["f2", "v2"],
        ],
        stream: (key, id) => ({ [key]: [[id, ["f", "v"]]] }),
      },
      protocol2: {
        options: { protocol: 2 },
        zrange: ["a", "1", "b", "2"],
        hrandfield: ["f1", "v1", "f2", "v2"],
        stream: (key, id) => [[key, [[id, ["f", "v"]]]]],
      },
    };

    for (const [name, expected] of Object.entries(MAPPINGS)) {
      it(`${name}: XREAD, ZRANGE WITHSCORES and HRANDFIELD WITHVALUES`, async () => {
        const client = await connect(expected.options);
        const stream = `test:v6char:p8:stream:${name}`;
        const zset = `test:v6char:p8:zset:${name}`;
        const hash = `test:v6char:p8:hash:${name}`;
        await client.del(stream, zset, hash);
        const id = await client.xadd(stream, "*", "f", "v");
        await client.zadd(zset, 1, "a", 2, "b");
        await client.hset(hash, "f1", "v1", "f2", "v2");
        (await client.call("XREAD", "STREAMS", stream, "0")).should.eql(
          expected.stream(stream, id)
        );
        (await client.call("ZRANGE", zset, 0, -1, "WITHSCORES")).should.eql(expected.zrange);
        const fields = await client.call("HRANDFIELD", hash, 2, "WITHVALUES");
        // HRANDFIELD order is random: check the shape, then compare sorted pairs.
        const nested = Array.isArray(expected.hrandfield[0]);
        fields.length.should.equal(expected.hrandfield.length);
        fields.every((x) => Array.isArray(x)).should.equal(nested);
        const pairs = (r) => (nested ? r : [r.slice(0, 2), r.slice(2, 4)]).map(String).sort();
        pairs(fields).should.eql(pairs(expected.hrandfield));
        await client.del(stream, zset, hash);
      });
    }
  });

  describe("P5 SELECT and reconnect", () => {
    it("uppercase call(SELECT) persists across a reconnect", async () => {
      const client = await connect();
      await client.call("SELECT", 3);
      await killAndWait(client, "ready");
      (await currentDb(client)).should.equal("3");
    });

    it("a rejected SELECT does not replace the remembered db", async () => {
      const client = await connect();
      await client.call("SELECT", 3);
      await client.call("SELECT", 99).should.be.rejectedWith(/DB index is out of range/);
      await killAndWait(client, "ready");
      (await currentDb(client)).should.equal("3");
    });

    it("a lowercase select() keeps a read queued during reconnect on the selected db", async () => {
      const client = await connect();
      const key = "test:v6char:p5:queued";
      await client.set(key, "db0");
      await client.select(3);
      await client.set(key, "db3");
      const id = await client.call("CLIENT", "ID");
      const closes = on(client, "close", deadline());
      await admin.call("CLIENT", "KILL", "ID", String(id));
      for await (const _ of closes) {
        break;
      }
      client.status.should.not.equal("ready");
      (await client.get(key)).should.equal("db3");
      (await currentDb(client)).should.equal("3");
      await client.del(key);
      await client.select(0);
      await client.del(key);
    });

    // Known upstream issue (ioredis 6.1.1): the db to restore is recorded when SELECT is
    // sent, not when it succeeds, and the rollback only covers one in-flight SELECT. Two
    // overlapping invalid SELECTs leave the invalid index recorded, so the reconnect replays it,
    // gets an error, and the client ends up on db 0.
    it("known issue: overlapping invalid SELECTs lose the selected db on reconnect", async () => {
      const client = await connect();
      await client.select(3);
      const results = await client.pipeline().call("SELECT", 99).call("SELECT", 98).exec();
      results
        .map(([err]) => err.message)
        .should.eql(["ERR DB index is out of range", "ERR DB index is out of range"]);
      const [error] = await killAndWait(client, "error");
      error.message.should.match(/DB index is out of range/);
      (await currentDb(client)).should.equal("0");
    });

    // Known upstream issue (ioredis 6.1.1): SELECT inside a MULTI that is then DISCARDed is
    // still remembered, so the reconnect selects db 3 although the live connection was on db 0.
    it("known issue: SELECT inside a discarded MULTI is restored on reconnect", async () => {
      const client = await connect();
      await client.call("MULTI");
      await client.call("SELECT", 3);
      await client.call("DISCARD");
      (await currentDb(client)).should.equal("0");
      await killAndWait(client, "ready");
      (await currentDb(client)).should.equal("3");
    });

    it("PUNSUBSCRIBE with enableAutoPipelining leaves the connection usable", async () => {
      const client = await connect({ enableAutoPipelining: true });
      await client.psubscribe("test:v6char:p5:*");
      (await client.punsubscribe("test:v6char:p5:*")).should.equal(0);
      ((await client.get("test:v6char:p5:missing")) === null).should.be.true();
    });
  });
});
