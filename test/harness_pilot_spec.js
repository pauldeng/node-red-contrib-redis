"use strict";

// Pilot for the real Node-RED harness (docs/PLAN.md 6.7): one reply-shape case, one lifecycle
// case, one write case and one Catch case, each observed only through the admin API, /comms
// and direct Redis clients.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { on } = require("node:events");
const { directRedis, redisConfigNode } = require("./helpers/deployment");
const { catchNode, check, complete, debug, flow, inject } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const CONFIG = redisConfigNode("config1", "Local");
const T = { timeout: 30_000 }; // bounds each whole case, handshakes included

describe("real Node-RED harness pilot", () => {
  let nr;
  let client;

  before(async () => {
    nr = await startNodeRed();
    try {
      // commandTimeout bounds every probe, so a stalled Redis cannot hang the hooks.
      client = directRedis({ commandTimeout: 10_000 });
    } catch (err) {
      await nr.stop();
      throw err;
    }
  });

  after(async () => {
    try {
      if (client) {
        const keys = await client.keys("test:pilot:*");
        if (keys.length > 0) {
          await client.del(keys);
        }
      }
    } finally {
      try {
        client?.disconnect();
      } finally {
        await nr?.stop(); // always runs, whatever the Redis cleanup did
      }
    }
  });

  it(
    "ZRANGE WITHSCORES keeps the legacy flat string array (asserted inside the flow)",
    T,
    async () => {
      const key = "test:pilot:zset";
      await client.del(key);
      await client.zadd(key, 1, "a", 2, "b");
      // Debug re-encodes the reply, so the Function node checks the exact shape in-process.
      await nr.deploy([
        CONFIG,
        ...flow(
          inject("inj", [key, "0", "-1", "WITHSCORES"], ["cmd"]),
          {
            id: "cmd",
            type: "redis-command",
            server: "config1",
            command: "ZRANGE",
            name: "ZRANGE",
            topic: "",
            params: "[]",
            wires: [["check"]],
          },
          check(
            "check",
            `assert.ok(Array.isArray(msg.payload));
          assert.strictEqual(msg.payload.length, 4);
          ["a", "1", "b", "2"].forEach((v, i) => assert.strictEqual(msg.payload[i], v));`,
            ["dbg-zrange"]
          ),
          debug("dbg-zrange")
        ),
      ]);
      const cursor = nr.mark();
      await nr.inject("inj");
      const hit = await nr.waitFor("debug", (d) => d.id === "dbg-zrange", { after: cursor });
      assert.deepEqual(hit.data.msg.payload, { ok: true });
    }
  );

  it("redeploy while redis-in BLPOP blocks closes the dedicated connection", T, async () => {
    const key = "test:pilot:blpop";
    await client.del(key);
    // Own the MONITOR client (client.monitor() hides its duplicate): disconnect it on every path.
    // No lazyConnect: the constructor connects in the background, so the only wait is the
    // "monitoring" event with its deadline (an awaited connect() has no deadline). The
    // listeners are added in the same tick as the constructor, so no event is missed.
    const monitor = directRedis({ monitor: true, maxRetriesPerRequest: 0 });
    try {
      const records = on(monitor, "monitor", { signal: AbortSignal.timeout(15_000) });
      const entered = on(monitor, "monitoring", { signal: AbortSignal.timeout(10_000) });
      for await (const _ of entered) {
        break;
      }
      await nr.deploy([
        CONFIG,
        ...flow(
          {
            id: "in",
            type: "redis-in",
            server: "config1",
            command: "blpop",
            topic: key,
            obj: false,
            timeout: 0, // blocks forever: only the redeploy can end the read
            groupname: "",
            consumername: "",
            wires: [["dbg-blpop"]],
          },
          debug("dbg-blpop")
        ),
      ]);
      let source;
      try {
        for await (const [, args, src] of records) {
          if (String(args[0]).toLowerCase() === "blpop" && args[1] === key) {
            source = src;
            break;
          }
        }
      } catch (err) {
        assert.notEqual(err.name, "AbortError", "redis-in never sent BLPOP within 15 s");
        throw err;
      }
      const blocked = (await client.client("LIST"))
        .split("\n")
        .find((l) => l.includes(`addr=${source} `));
      assert.match(blocked, /flags=\w*b/, "the read is blocked on its own connection");

      await nr.deploy([CONFIG]); // full deploy closes the node while the read blocks
      await client.rpush(key, "late");
      assert.equal(await client.lpop(key), "late", "the closed node must not consume the item");
      assert.ok(
        !(await client.client("LIST")).includes(`addr=${source} `),
        "blocking connection is gone"
      );
    } finally {
      monitor.disconnect();
    }
  });

  it("inject -> redis-out rpush completes, then the key holds the payload", T, async () => {
    const key = "test:pilot:out";
    await client.del(key);
    await nr.deploy([
      CONFIG,
      ...flow(
        inject("inj", "hello", ["out"]),
        {
          id: "out",
          type: "redis-out",
          server: "config1",
          command: "rpush",
          topic: key,
          obj: false,
          wires: [],
        },
        complete("done", ["out"], ["dbg-rpush"]),
        debug("dbg-rpush")
      ),
    ]);
    const cursor = nr.mark();
    await nr.inject("inj");
    await nr.waitFor("debug", (d) => d.id === "dbg-rpush", { after: cursor });
    assert.deepEqual(await client.lrange(key, 0, -1), ["hello"]);
  });

  it("a Redis error reaches a Catch node", T, async () => {
    await nr.deploy([
      CONFIG,
      ...flow(
        inject("inj", ["a", "b"], ["cmd"]),
        {
          id: "cmd",
          type: "redis-command",
          server: "config1",
          command: "GET",
          name: "GET",
          topic: "",
          params: "[]",
          wires: [[]],
        },
        catchNode("catch", ["cmd"], ["dbg-catch"]),
        debug("dbg-catch")
      ),
    ]);
    const cursor = nr.mark();
    await nr.inject("inj");
    const hit = await nr.waitFor("debug", (d) => d.id === "dbg-catch", { after: cursor });
    assert.match(hit.data.msg.error.message, /wrong number of arguments/i);
  });
});
