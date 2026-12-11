"use strict";

// Characterization tests for reply shapes that ioredis v6 gates behind case-sensitive
// command-name lookups (Command.setReplyTransformer keys on the literal registered name,
// e.g. "xread", never "XREAD"). redis-command dispatches whatever case is saved on the node
// — the editor now suggests uppercase — so these commands would bypass ioredis's reply
// legacy-shape mapping without the dispatch layer normalizing their case first (see
// CASE_SENSITIVE_TRANSFORM_COMMANDS / dispatchCommandName in redis.js).
//
// The first suite pins the (ioredis v6, RESP3, legacy reply mapping) reply shapes for HRANDFIELD
// WITHVALUES, VSIM WITHSCORES, XREAD, XREADGROUP, and the ten ioredis "sorted-set pair"
// commands (zdiff/zinter/zpopmax/zpopmin/zunion/zrandmember/zrange/zrangebyscore/zrevrange/
// zrevrangebyscore), verified to match the pre-upgrade ioredis v5/RESP2 shapes. It runs them
// through redis-command on the real Node-RED harness; each shape is checked inside the flow.
// See docs/superpowers/specs/2026-08-08-ioredis-v6-resp3-unix-socket-release-plan.md.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { on, once } = require("node:events");
const { directRedis, redisConfigNode } = require("./helpers/deployment");
const { startNodeRed } = require("./helpers/node-red");
const { caseFlow, runBatch } = require("./helpers/topology");

const P = "test:t4:v6char:";
const CONFIG = redisConfigNode("config1", "Local");
const T = { timeout: 30_000 };

// In-flow check: the reply is the legacy FLAT [member, score, member, score, ...] array (not
// RESP3's nested pairs) with the right member -> value data, without depending on tie-break
// order. `approx` compares scores as numbers.
const PAIRS = `const pairs = (a, expected, approx) => {
  assert.ok(Array.isArray(a), "expected an array");
  assert.equal(a.length, expected.length * 2);
  const got = {};
  for (let i = 0; i < a.length; i += 2) { got[a[i]] = a[i + 1]; }
  expected.forEach(([m, v]) => {
    assert.ok(m in got, "missing " + m);
    if (approx) {
      assert.equal(typeof got[m], "string");
      assert.ok(Math.abs(parseFloat(got[m]) - parseFloat(v)) < 0.0001);
    } else {
      assert.equal(got[m], v);
    }
  });
};
`;

const STREAM_CHECK = (key) => `assert.ok(Array.isArray(msg.payload));
assert.equal(msg.payload.length, 1);
assert.equal(msg.payload[0][0], ${JSON.stringify(key)});
assert.ok(Array.isArray(msg.payload[0][1]));
same(msg.payload[0][1][0][1], ["f1", "v1"]);`;

const ab = (id, scores) => ({
  id,
  command: id.toUpperCase(),
  args: (key) => [key, ...scores],
  setup: (client, key) => client.call("ZADD", key, "1", "a", "2", "b"),
  expected: [
    ["a", "1"],
    ["b", "2"],
  ],
});

const SORTED_SET_PAIR_CASES = [
  ab("zrange", ["0", "-1", "WITHSCORES"]),
  ab("zrangebyscore", ["-inf", "+inf", "WITHSCORES"]),
  ab("zrevrange", ["0", "-1", "WITHSCORES"]),
  ab("zrevrangebyscore", ["+inf", "-inf", "WITHSCORES"]),
  ab("zrandmember", ["2", "WITHSCORES"]),
  ab("zpopmin", ["2"]),
  ab("zpopmax", ["2"]),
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

// One redis-command row per case; the Function node of each chain checks the exact shape.
function buildCases(vectorSetsSupported) {
  const rows = [
    {
      id: "hrandfield",
      command: "HRANDFIELD",
      payload: [`${P}hash`, "2", "WITHVALUES"],
      check: `${PAIRS}pairs(msg.payload, [["f1", "v1"], ["f2", "v2"]], false);`,
    },
    {
      id: "xread",
      command: "XREAD",
      payload: ["COUNT", "10", "STREAMS", `${P}stream:xread`, "0"],
      check: STREAM_CHECK(`${P}stream:xread`),
    },
    {
      id: "xreadgroup",
      command: "XREADGROUP",
      payload: [
        "GROUP",
        "v6chargrp",
        "cons1",
        "COUNT",
        "10",
        "STREAMS",
        `${P}stream:xreadgroup`,
        ">",
      ],
      check: STREAM_CHECK(`${P}stream:xreadgroup`),
    },
  ];
  if (vectorSetsSupported) {
    rows.push({
      id: "vsim",
      command: "VSIM",
      payload: [`${P}vectorset`, "VALUES", "3", "1", "2", "3", "WITHSCORES"],
      check: `assert.ok(Array.isArray(msg.payload));
assert.equal(msg.payload.length, 2);
assert.equal(msg.payload[0], "elem1");
assert.equal(typeof msg.payload[1], "string");
assert.ok(Math.abs(parseFloat(msg.payload[1]) - 1) < 0.001);`,
    });
  }
  for (const c of SORTED_SET_PAIR_CASES) {
    rows.push({
      id: c.id,
      command: c.command,
      payload: c.args(`${P}zset:${c.id}`),
      check: `${PAIRS}pairs(msg.payload, ${JSON.stringify(c.expected)}, true);`,
    });
  }
  return rows;
}

describe("ioredis v6 case-sensitive reply transform characterization", () => {
  let nr;
  let probe;
  let cases;

  const run = (ids) =>
    runBatch(
      nr,
      cases.filter((c) => ids.includes(c.id))
    );

  before(async () => {
    nr = await startNodeRed();
    try {
      probe = directRedis({ commandTimeout: 10_000 });
      const vectorSetsSupported = (await probe.call("COMMAND", "INFO", "VADD"))[0] !== null;
      await probe.hset(`${P}hash`, "f1", "v1", "f2", "v2");
      await probe.xadd(`${P}stream:xread`, "*", "f1", "v1");
      await probe.xadd(`${P}stream:xreadgroup`, "*", "f1", "v1");
      await probe.xgroup("CREATE", `${P}stream:xreadgroup`, "v6chargrp", "0");
      if (vectorSetsSupported) {
        await probe.call("VADD", `${P}vectorset`, "VALUES", "3", "1", "2", "3", "elem1");
      }
      for (const c of SORTED_SET_PAIR_CASES) {
        await c.setup(probe, `${P}zset:${c.id}`);
      }
      cases = buildCases(vectorSetsSupported);
      await nr.deploy(caseFlow(CONFIG, cases));
    } catch (err) {
      probe?.disconnect();
      await nr.stop();
      throw err;
    }
  });

  after(async () => {
    try {
      if (probe) {
        for (const key of await probe.keys(`${P}*`)) {
          await probe.del(key);
        }
      }
    } finally {
      probe?.disconnect();
      await nr.stop();
    }
  });

  it("HRANDFIELD WITHVALUES returns the legacy flat [field, value, ...] array", T, async () => {
    await run(["hrandfield"]);
  });

  it("VSIM WITHSCORES returns the legacy flat [member, score, ...] array", T, async (t) => {
    if (!cases.some((c) => c.id === "vsim")) {
      t.skip();
      return;
    }
    await run(["vsim"]);
  });

  it(
    "XREAD and XREADGROUP return the legacy nested [[stream, [[id, fields]]]] shape",
    T,
    async () => {
      await run(["xread", "xreadgroup"]);
    }
  );

  for (const c of SORTED_SET_PAIR_CASES) {
    it(`${c.command} keeps the legacy flat [member, score, ...] array`, T, async () => {
      await run([c.id]);
    });
  }
});

// ioredis 6.1.1 pins, one test per category (owner decision): numeric precision (P3), the reply
// shapes of the mapping the node uses, RESP3 with legacy mapping (P8), and SELECT across a
// reconnect (P5, backs CHANGELOG B7). An ioredis upgrade that changes any of them is noticed here.
describe("ioredis 6.1 numeric precision, legacy reply shapes and SELECT/reconnect", () => {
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
      const key = `${P}p3:incr`;
      await client.set(key, "9007199254740990");
      assert.equal(await client.incrby(key, 1), 9007199254740991);
      await client.set(key, "9007199254740992");
      const lossy = await client.incrby(key, 1);
      assert.equal(typeof lossy, "number");
      assert.equal(lossy, 9007199254740992); // true value is ...993
      assert.equal(await client.get(key), "9007199254740993");
      await client.set(key, "9007199254740992");
      assert.equal(await client.call("INCRBY", key, 1), 9007199254740992);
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
    };

    for (const [name, expected] of Object.entries(MAPPINGS)) {
      it(`${name}: XREAD, ZRANGE WITHSCORES and HRANDFIELD WITHVALUES`, async () => {
        const client = await connect(expected.options);
        const stream = `${P}p8:stream:${name}`;
        const zset = `${P}p8:zset:${name}`;
        const hash = `${P}p8:hash:${name}`;
        await client.del(stream, zset, hash);
        const id = await client.xadd(stream, "*", "f", "v");
        await client.zadd(zset, 1, "a", 2, "b");
        await client.hset(hash, "f1", "v1", "f2", "v2");
        assert.deepEqual(
          await client.call("XREAD", "STREAMS", stream, "0"),
          expected.stream(stream, id)
        );
        assert.deepEqual(await client.call("ZRANGE", zset, 0, -1, "WITHSCORES"), expected.zrange);
        const fields = await client.call("HRANDFIELD", hash, 2, "WITHVALUES");
        // HRANDFIELD order is random: check the shape, then compare sorted pairs.
        const nested = Array.isArray(expected.hrandfield[0]);
        assert.equal(fields.length, expected.hrandfield.length);
        assert.equal(
          fields.every((x) => Array.isArray(x)),
          nested
        );
        const pairs = (r) => (nested ? r : [r.slice(0, 2), r.slice(2, 4)]).map(String).sort();
        assert.deepEqual(pairs(fields), pairs(expected.hrandfield));
        await client.del(stream, zset, hash);
      });
    }
  });

  describe("P5 SELECT and reconnect", () => {
    it("uppercase call(SELECT) persists across a reconnect", async () => {
      const client = await connect();
      await client.call("SELECT", 3);
      await killAndWait(client, "ready");
      assert.equal(await currentDb(client), "3");
    });
  });
});
