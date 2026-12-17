"use strict";

// redis-out on the real Node-RED harness. One deploy holds one chain for each table row:
// inject -> source Function (sends the row's messages in order) -> redis-out. A Complete node
// on redis-out reports each finished message (property n) and a Catch node reports errors.
// A test reads the key one time after its completion record, so there are no fixed delays.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { on, once } = require("node:events");
const { onCommands } = require("./helpers/resp-peer");
const { directRedis, redisConfigNode } = require("./helpers/deployment");
const { catchNode, complete, debug, flow, inject } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const CONFIG = redisConfigNode("config1", "Local");
const P = "test:t4:out:";
const WIDE = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ["f" + i, "v" + i]));
const eq = (actual, expected) => assert.deepEqual(actual, expected);

// Debug node that shows only msg.n, so a large payload never reaches the Debug encoder.
const debugN = (id) => ({
  id,
  type: "debug",
  active: true,
  tosidebar: true,
  complete: "n",
  targetType: "msg",
  wires: [],
});

// obj:true serialization (S5): one table for every command that JSON-encodes the payload.
// The object (or member) must come back from Redis as JSON text.
const JSON_ROWS = [
  { command: "rpush", payload: { a: 1 }, expect: { a: 1 }, read: (c, k) => c.lrange(k, 0, -1) },
  {
    command: "lpush",
    payload: { flag: true },
    expect: { flag: true },
    read: (c, k) => c.lrange(k, 0, -1),
  },
  {
    command: "zadd",
    payload: { score: 5, member: { id: 99, name: "task" } },
    expect: { id: 99, name: "task" },
    read: (c, k) => c.zrange(k, 0, -1),
  },
];

// The Docker runner sets REDIS_DEPLOYMENT: only there is Redis disposable, so only there may
// the suite write and delete the empty key "". Against your own Redis these rows are skipped.
const DISPOSABLE = Boolean(process.env.REDIS_DEPLOYMENT);

// R6: a missing topic is not rejected; ioredis sends the empty key, a valid Redis key.
// Pinned behavior. Completion (not Catch) proves no error. Both rows write the key "".
const EMPTY_KEY_ROWS = [
  {
    id: "missing-topic-omitted",
    command: "rpush",
    nodeTopic: () => undefined,
    msgs: () => [{ payload: "x" }],
    verify: async (c) => assert.ok((await c.lrange("", 0, -1)).includes("x")),
  },
  {
    id: "missing-topic-null",
    command: "rpush",
    nodeTopic: () => undefined,
    msgs: () => [{ payload: "y", topic: null }],
    verify: async (c) => assert.ok((await c.lrange("", 0, -1)).includes("y")),
  },
];

// Row: id, command, obj, msgs(k) (sent in order), optional nodeTopic(k) (default k), seed(c, k),
// verify(c, k) after completion, or error (regex on the Catch message) instead of verify.
const ROWS = [
  {
    id: "rpush",
    command: "rpush",
    msgs: () => [{ payload: "item1" }],
    verify: async (c, k) => eq(await c.lrange(k, 0, -1), ["item1"]),
  },
  {
    id: "rpush-seq",
    command: "rpush",
    msgs: () => [{ payload: "first" }, { payload: "second" }, { payload: "third" }],
    verify: async (c, k) => eq(await c.lrange(k, 0, -1), ["first", "second", "third"]),
  },
  {
    id: "rpush-topic-override",
    command: "rpush",
    nodeTopic: (k) => k + ":default",
    msgs: (k) => [{ topic: k + ":override", payload: "overridden" }],
    verify: async (c, k) => {
      eq(await c.lrange(k + ":override", 0, -1), ["overridden"]);
      eq(await c.lrange(k + ":default", 0, -1), []);
    },
  },
  {
    id: "lpush",
    command: "lpush",
    msgs: () => [{ payload: "first" }, { payload: "second" }],
    verify: async (c, k) => eq(await c.lrange(k, 0, -1), ["second", "first"]),
  },
  {
    id: "rpushx-exists",
    command: "rpushx",
    seed: (c, k) => c.rpush(k, "seed"),
    msgs: () => [{ payload: "appended" }],
    verify: async (c, k) => eq(await c.lrange(k, 0, -1), ["seed", "appended"]),
  },
  {
    id: "rpushx-none",
    command: "rpushx",
    msgs: () => [{ payload: "ignored" }],
    verify: async (c, k) => assert.equal(await c.exists(k), 0),
  },
  {
    id: "lpushx-exists",
    command: "lpushx",
    seed: (c, k) => c.rpush(k, "seed"),
    msgs: () => [{ payload: "prepended" }],
    verify: async (c, k) => eq(await c.lrange(k, 0, -1), ["prepended", "seed"]),
  },
  {
    id: "lpushx-none",
    command: "lpushx",
    msgs: () => [{ payload: "ignored" }],
    verify: async (c, k) => assert.equal(await c.exists(k), 0),
  },
  ...(DISPOSABLE ? EMPTY_KEY_ROWS : []),
  ...JSON_ROWS.map((r) => ({
    id: r.command + "-json",
    command: r.command,
    obj: true,
    msgs: () => [{ payload: r.payload }],
    verify: async (c, k) => {
      const items = await r.read(c, k);
      assert.equal(items.length, 1);
      eq(JSON.parse(items[0]), r.expect);
    },
  })),
  {
    id: "xadd-obj",
    command: "xadd",
    obj: true,
    msgs: () => [{ payload: { temperature: "22", unit: "C" } }],
    verify: async (c, k) => {
      const entries = await c.xrange(k, "-", "+");
      assert.equal(entries.length, 1);
      eq(entries[0][1], ["temperature", "22", "unit", "C"]);
    },
  },
  {
    id: "xadd-primitive",
    command: "xadd",
    msgs: () => [{ payload: "sensor-reading" }],
    verify: async (c, k) => eq((await c.xrange(k, "-", "+"))[0][1], ["value", "sensor-reading"]),
  },
  {
    id: "xadd-array",
    command: "xadd",
    msgs: () => [{ payload: ["city", "Auckland", "country", "NZ"] }],
    verify: async (c, k) =>
      eq((await c.xrange(k, "-", "+"))[0][1], ["city", "Auckland", "country", "NZ"]),
  },
  {
    id: "xadd-multi",
    command: "xadd",
    obj: true,
    msgs: () => [{ payload: { seq: "1" } }, { payload: { seq: "2" } }, { payload: { seq: "3" } }],
    verify: async (c, k) => assert.equal(await c.xlen(k), 3),
  },
  {
    // R5: an object payload with many fields is flattened in linear time and keeps its order.
    id: "xadd-wide",
    command: "xadd",
    msgs: () => [{ payload: WIDE }],
    verify: async (c, k) => {
      const fields = (await c.xrange(k, "-", "+"))[0][1];
      assert.equal(fields.length, 10_000);
      eq(fields.slice(0, 4), ["f0", "v0", "f1", "v1"]);
      eq(fields.slice(-2), ["f4999", "v4999"]);
    },
  },
  {
    id: "zadd-obj",
    command: "zadd",
    msgs: () => [{ payload: { score: 42, member: "job-a" } }],
    verify: async (c, k) => assert.equal(await c.zscore(k, "job-a"), "42"),
  },
  {
    id: "zadd-array",
    command: "zadd",
    msgs: () => [{ payload: [10, "alpha", 20, "beta"] }],
    verify: async (c, k) =>
      eq(await c.zrange(k, 0, -1, "WITHSCORES"), ["alpha", "10", "beta", "20"]),
  },
  {
    id: "zadd-update",
    command: "zadd",
    msgs: () => [
      { payload: { score: 1, member: "item" } },
      { payload: { score: 99, member: "item" } },
    ],
    verify: async (c, k) => assert.equal(await c.zscore(k, "item"), "99"),
  },
  // Errors reach a Catch node.
  {
    id: "err-empty-topic",
    command: "rpush",
    nodeTopic: () => "",
    msgs: () => [{ topic: "", payload: "should-fail" }],
    error: /Missing topic/,
  },
  {
    id: "err-zadd-string",
    command: "zadd",
    msgs: () => [{ payload: "invalid-payload" }],
    error: /zadd requires payload/,
  },
  {
    id: "err-zadd-nomember",
    command: "zadd",
    msgs: () => [{ payload: { score: 5 } }],
    error: /zadd requires payload/,
    verify: async (c, k) => assert.equal(await c.exists(k), 0, "nothing written"),
  },
  {
    id: "err-wrongtype",
    command: "rpush",
    seed: (c, k) => c.set(k, "i-am-a-string"),
    msgs: () => [{ payload: "item" }],
    error: /WRONGTYPE/,
  },
];

function chain(row) {
  const k = P + row.id;
  const topic = row.nodeTopic ? row.nodeTopic(k) : k;
  const msgs = row.msgs(k).map((m, i) => ({ ...m, n: i + 1 }));
  const id = row.id;
  return [
    inject("inj-" + id, undefined, ["src-" + id]),
    {
      id: "src-" + id,
      type: "function",
      outputs: 1,
      func: `return [${JSON.stringify(msgs)}];`,
      wires: [["out-" + id]],
    },
    {
      id: "out-" + id,
      type: "redis-out",
      server: "config1",
      command: row.command,
      topic,
      obj: Boolean(row.obj),
      wires: [],
    },
    complete("cmp-" + id, ["out-" + id], ["done-" + id]),
    debugN("done-" + id),
    catchNode("catch-" + id, ["out-" + id], ["err-" + id]),
    debug("err-" + id),
  ];
}

// Waits for the row's last completion (n == message count) or its Catch record.
function finished(nr, row) {
  const count = row.msgs(P + row.id).length;
  const kind = row.error ? "err-" : "done-";
  return nr.waitFor("debug", (d) => d.id === kind + row.id && (row.error || d.msg === count));
}

describe("redis-out node", () => {
  let nr;
  let client;
  const results = new Map();

  before(
    async () => {
      nr = await startNodeRed();
      try {
        client = directRedis({ commandTimeout: 10_000 });
        const stale = await client.keys(P + "*");
        const doomed = [...(DISPOSABLE ? [""] : []), ...stale];
        if (doomed.length > 0) {
          await client.del(...doomed);
        }
        for (const row of ROWS) {
          await row.seed?.(client, P + row.id);
        }
        await nr.deploy([CONFIG, ...flow(...ROWS.map(chain))]);
        for (const row of ROWS) {
          await nr.inject("inj-" + row.id);
        }
        for (const row of ROWS) {
          results.set(row.id, await finished(nr, row));
        }
      } catch (err) {
        client?.disconnect();
        await nr.stop();
        throw err;
      }
    },
    { timeout: 60_000 }
  );

  after(async () => {
    try {
      const keys = await client.keys(P + "*");
      const doomed = [...(DISPOSABLE ? [""] : []), ...keys];
      if (doomed.length > 0) {
        await client.del(...doomed);
      }
    } finally {
      try {
        client.disconnect();
      } finally {
        await nr.stop();
      }
    }
  });

  for (const row of ROWS) {
    it(row.id, async () => {
      const k = P + row.id;
      if (row.error) {
        assert.match(results.get(row.id).data.msg.error.message, row.error);
        await row.verify?.(client, k);
      } else {
        await row.verify(client, k);
      }
    });
  }

  it("publish delivers a plain string, JSON for obj:true, and honors msg.topic", async () => {
    const pub = [
      { id: "pub-plain", obj: false, msgs: () => [{ payload: "ping" }], want: "ping" },
      {
        id: "pub-json",
        obj: true,
        msgs: () => [{ payload: { hello: "world" } }],
        want: '{"hello":"world"}',
      },
      {
        id: "pub-override",
        obj: false,
        nodeTopic: (k) => k + ":default",
        msgs: (k) => [{ topic: k, payload: "routed" }],
        want: "routed",
      },
    ].map((r) => ({ ...r, command: "publish" }));
    const sub = directRedis({ commandTimeout: 10_000 });
    try {
      // subscribe() resolves on the SUBSCRIBE reply: the publish below cannot be missed.
      await sub.subscribe(...pub.map((r) => P + r.id));
      const messages = on(sub, "message", { signal: AbortSignal.timeout(15_000) });
      await nr.deploy([CONFIG, ...flow(...pub.map(chain))]);
      for (const r of pub) {
        await nr.inject("inj-" + r.id);
      }
      const got = new Map();
      for await (const [channel, message] of messages) {
        got.set(channel, message);
        if (got.size === pub.length) {
          break;
        }
      }
      for (const r of pub) {
        assert.equal(got.get(P + r.id), r.want, r.id);
      }
    } finally {
      sub.disconnect();
    }
  });
  // Close while the connection is not ready (unreachable server, client still retrying): the
  // node must release it without queuing QUIT, and the redeploy must finish.
  // A peer that accepts TCP and never answers the handshake keeps the client "connecting".
  it("a redeploy closes a redis-out whose connection is not ready", async () => {
    const commands = [];
    const sockets = new Set();
    const closed = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => closed.add(socket));
      onCommands(socket, (words) => commands.push(words[0]));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const down = redisConfigNode("cfg-down", "Down", {
        host: "127.0.0.1",
        port: server.address().port,
        connectTimeout: 60_000,
      });
      const out = { id: "out-down", type: "redis-out", server: "cfg-down", command: "rpush" };
      // The iterator exists before the deploy, so the connection cannot be missed.
      const connections = on(server, "connection", { signal: AbortSignal.timeout(10_000) });
      await nr.deploy([down, ...flow({ ...out, topic: P + "down", obj: false, wires: [] })]);
      let socket;
      for await (const [s] of connections) {
        socket = s;
        break;
      }
      await nr.deploy([CONFIG]);
      // The node must end the stalled connection itself, without queuing QUIT.
      if (!closed.has(socket)) {
        await once(socket, "close", { signal: AbortSignal.timeout(10_000) });
      }
      assert.ok(!commands.includes("quit"), `no QUIT on a not-ready connection: ${commands}`);
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    }
  });
});
