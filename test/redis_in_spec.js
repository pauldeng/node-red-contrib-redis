"use strict";

// redis-in on the real Node-RED harness (docs/PLAN.md 6.7). Messages are checked inside the
// flow (seqCheck), so the Debug node only carries { ok } and exact shapes survive its encoding.
// Data for BLPOP / XREADGROUP is pushed before the read starts; pub/sub waits for the node's
// "subscribed" status. A MONITOR client proves that a read blocked, the COUNT of a read, and
// the timeout the node sent (docs/PLAN.md 6.2 rule 4). Stubs of Redis.prototype are gone: the
// transient failures are real (WRONGTYPE on the key, NOGROUP before XGROUP CREATE).
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, on } = require("node:events");
const { directRedis, redisConfigNode } = require("./helpers/deployment");
const { debug, flow, inject } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const P = "test:t4:redis_in:";
const CONFIG = redisConfigNode("config1", "Local");
const T = { timeout: 60_000 }; // bounds each whole case, handshakes included
const OK = { ok: true };
const NOSUB_USER = "t4_redis_in_nosub";

// Records every MONITOR line. find() looks at the history first, then at live records, with a
// deadline. nth counts matching records.
function recorder(monitor) {
  const bus = new EventEmitter();
  const records = [];
  monitor.on("monitor", (time, args, source) => {
    const rec = { args: args.map(String), source };
    records.push(rec);
    bus.emit("record", rec);
  });
  const find = async (predicate, { ms = 15_000, nth = 1 } = {}) => {
    const live = on(bus, "record", { signal: AbortSignal.timeout(ms) }); // first: nothing is missed
    try {
      const seen = records.filter(predicate);
      if (seen.length >= nth) {
        return seen[nth - 1];
      }
      let count = seen.length;
      for await (const [rec] of live) {
        if (predicate(rec) && ++count === nth) {
          return rec;
        }
      }
    } catch (err) {
      assert.notEqual(err.name, "AbortError", `no MONITOR record #${nth} within ${ms} ms`);
      throw err;
    } finally {
      await live.return();
    }
    throw new Error("unreachable");
  };
  return { records, find };
}

// redis-in node whose output goes to `${id}-chk` (see seqCheck).
function inNode(id, command, topic, { obj = false, server = "config1", ...extra } = {}) {
  return {
    id,
    type: "redis-in",
    server,
    command,
    topic,
    obj,
    timeout: 0,
    groupname: "",
    consumername: "",
    wires: [[`${id}-chk`]],
    ...extra,
  };
}

// Compares each message with expected[n] by JSON text (realm-safe, key order is the node's
// send order, so the output keys are checked too). Sends { ok: true } after the last one.
// An unexpected message sends { ok: false, detail }.
function seqCheck(id, expected) {
  return {
    id: `${id}-chk`,
    type: "function",
    outputs: 1,
    libs: [],
    func: `const want = ${JSON.stringify(expected)};
const n = context.get("n") || 0;
const got = {};
for (const k of Object.keys(msg)) { if (k !== "_msgid") { got[k] = msg[k]; } }
if (JSON.stringify(got) !== JSON.stringify(want[n])) {
  return { payload: { ok: false, detail: "#" + n + " got " + JSON.stringify(got) + " want " + JSON.stringify(want[n]) } };
}
context.set("n", n + 1);
return n + 1 === want.length ? { payload: { ok: true } } : null;`,
    wires: [[`d-${id}`]],
  };
}

// The Function node sets its own status and passes the message on: a canary for "nothing else
// came" checks (see quiet()).
const CANARY = [
  inject("canary-inj", "x", ["canary"]),
  {
    id: "canary",
    type: "function",
    outputs: 1,
    libs: [],
    func: 'node.status({ text: "canary" });\nreturn msg;',
    wires: [["d-canary"]],
  },
  debug("d-canary"),
];

describe("redis-in on the real Node-RED harness", () => {
  let nr;
  let client;
  let monitor;
  let mon;

  async function cleanup() {
    const keys = await client.keys(`${P}*`);
    if (keys.length > 0) {
      await client.del(keys);
    }
    await client.acl("DELUSER", NOSUB_USER);
  }

  before(async () => {
    nr = await startNodeRed();
    try {
      client = directRedis({ commandTimeout: 10_000 });
      // No lazyConnect: the constructor connects, and "monitoring" has a deadline.
      monitor = directRedis({ monitor: true, maxRetriesPerRequest: 0 });
      const entered = on(monitor, "monitoring", { signal: AbortSignal.timeout(10_000) });
      mon = recorder(monitor);
      for await (const _ of entered) {
        break;
      }
      await cleanup();
    } catch (err) {
      monitor?.disconnect();
      client?.disconnect();
      await nr.stop();
      throw err;
    }
  });

  after(async () => {
    try {
      await cleanup();
    } finally {
      try {
        monitor?.disconnect();
        client?.disconnect();
      } finally {
        await nr?.stop();
      }
    }
  });

  async function expectOk(ids) {
    for (const id of ids) {
      const hit = await nr.waitFor("debug", (d) => d.id === `d-${id}` && "ok" in d.msg.payload);
      assert.deepEqual(hit.data.msg.payload, OK, id);
    }
  }

  async function subscribed(id) {
    const hit = await nr.waitFor("status", (d, rec) => rec.id === id && d.text === "subscribed");
    assert.equal(hit.data.fill, "green", id);
    assert.equal(hit.data.shape, "dot", id);
  }

  // Deploys the canary, pushes data with `push`, and proves that none of `oldIds` (node ids
  // for status, Debug ids for debug) produced anything after the deploy finished.
  async function quiet(oldIds, push) {
    await nr.deploy([CONFIG, ...flow(CANARY)]);
    const cursor = nr.mark();
    await push();
    await nr.inject("canary-inj");
    const late = [];
    await nr.waitFor(
      "debug",
      (d) => {
        if (oldIds.includes(d.id)) {
          late.push(`debug ${d.id}`);
        }
        return d.id === "d-canary";
      },
      { after: cursor }
    );
    await nr.waitFor(
      "status",
      (d, rec) => {
        if (oldIds.includes(rec.id) && Object.keys(d).length > 0) {
          late.push(`status ${rec.id} ${JSON.stringify(d)}`);
        }
        return rec.id === "canary" && d.text === "canary";
      },
      { after: cursor }
    );
    assert.deepEqual(late, []);
  }

  it(
    "delivers messages with exact shapes (JSON parse and fallback table, subscribed status)",
    T,
    async () => {
      const k = (id, suffix = "") => `${P}${id}${suffix}`;
      // [id, command, obj, push before the deploy, expected messages]
      const lists = [
        ["blpop-raw", "blpop", false, ["rpush", "hello"], [["hello"]]],
        ["blpop-json", "blpop", true, ["rpush", '{"k":"v"}'], [[{ k: "v" }]]],
        ["blpop-fallback", "blpop", true, ["rpush", "not-json"], [["not-json"]]],
        ["blpop-notobj", "blpop", false, ["rpush", '{"k":"v"}'], [['{"k":"v"}']]],
        ["brpop-raw", "brpop", false, ["lpush", "world"], [["world"]]],
        ["brpop-json", "brpop", true, ["lpush", '{"n":42}'], [[{ n: 42 }]]],
        ["brpop-order", "brpop", false, ["lpush", "a", "b"], [["a"], ["b"]]],
      ];
      const sorted = [
        // [id, command, obj, zadd args, expected {member, score} in order]
        [
          "bzpopmin",
          "bzpopmin",
          false,
          [5, "task-high", 1, "task-low"],
          [
            ["task-low", 1],
            ["task-high", 5],
          ],
        ],
        ["bzpopmin-json", "bzpopmin", true, [3, '{"name":"job1"}'], [[{ name: "job1" }, 3]]],
        ["bzpopmin-fallback", "bzpopmin", true, [2, "plain"], [["plain", 2]]],
        [
          "bzpopmax",
          "bzpopmax",
          false,
          [10, "task-high", 1, "task-low"],
          [
            ["task-high", 10],
            ["task-low", 1],
          ],
        ],
        ["bzpopmax-float", "bzpopmax", false, [3.14, "pi-task"], [["pi-task", 3.14]]],
      ];
      // [id, command, obj, topic, [channel, message] to publish, expected messages]
      const pubsub = [
        ["sub-raw", "subscribe", false, k("sub-raw"), [["", "hello sub"]], [["", "hello sub"]]],
        ["sub-json", "subscribe", true, k("sub-json"), [["", '{"x":1}']], [["", { x: 1 }]]],
        [
          "sub-fallback",
          "subscribe",
          true,
          k("sub-fallback"),
          [["", "plain-text"]],
          [["", "plain-text"]],
        ],
        [
          "sub-multi",
          "subscribe",
          false,
          k("sub-multi"),
          [
            ["", "msg1"],
            ["", "msg2"],
            ["", "msg3"],
          ],
          [
            ["", "msg1"],
            ["", "msg2"],
            ["", "msg3"],
          ],
        ],
        ["psub", "psubscribe", false, k("psub", ":*"), [[":news", "event"]], [[":news", "event"]]],
        [
          "psub-multi",
          "psubscribe",
          false,
          k("psub-multi", ":*"),
          [
            [":alpha", "1"],
            [":beta", "2"],
          ],
          [
            [":alpha", "1"],
            [":beta", "2"],
          ],
        ],
        [
          "psub-json",
          "psubscribe",
          true,
          k("psub-json", ":*"),
          [[":ch1", '{"type":"psubscribe"}']],
          [[":ch1", { type: "psubscribe" }]],
        ],
      ];
      const nodes = [];
      const ids = [];
      for (const [id, command, obj, push, want] of lists) {
        await client.del(k(id));
        await client[push[0]](k(id), ...push.slice(1));
        const expected = want.map(([payload]) => ({ topic: k(id), payload }));
        nodes.push(inNode(id, command, k(id), { obj }), seqCheck(id, expected), debug(`d-${id}`));
        ids.push(id);
      }
      for (const [id, command, obj, zadd, want] of sorted) {
        await client.del(k(id));
        await client.zadd(k(id), ...zadd);
        const expected = want.map(([member, score]) => ({
          topic: k(id),
          payload: { member, score },
        }));
        nodes.push(inNode(id, command, k(id), { obj }), seqCheck(id, expected), debug(`d-${id}`));
        ids.push(id);
      }
      const offline = [];
      for (const lazyConnect of [false, true]) {
        for (const command of ["subscribe", "psubscribe"]) {
          const id = `oq-${command}-${lazyConnect}`;
          const topic = command === "subscribe" ? k(id) : k(id, ":*");
          const channel = command === "subscribe" ? k(id) : k(id, ":one");
          pubsub.push([
            id,
            command,
            false,
            topic,
            [["", "hello offlineq"]],
            [["", "hello offlineq"]],
          ]);
          offline.push({ id, channel, config: `cfg-${id}`, lazyConnect });
        }
      }
      const publishes = [];
      for (const [id, command, obj, topic, pub, want] of pubsub) {
        const oq = offline.find((o) => o.id === id);
        const channel = (suffix) =>
          oq ? oq.channel : command === "psubscribe" ? k(id, suffix) : topic;
        const expected = want.map(([suffix, payload]) =>
          command === "psubscribe"
            ? { pattern: topic, topic: channel(suffix), payload }
            : { topic, payload }
        );
        nodes.push(
          inNode(id, command, topic, { obj, server: oq ? oq.config : "config1" }),
          seqCheck(id, expected),
          debug(`d-${id}`)
        );
        publishes.push([id, pub.map(([suffix, message]) => [channel(suffix), message])]);
        ids.push(id);
      }
      const configs = offline.map(({ config, lazyConnect }) =>
        redisConfigNode(config, `OfflineQueue ${config}`, {
          enableOfflineQueue: false,
          lazyConnect,
        })
      );
      await nr.deploy([CONFIG, ...configs, ...flow(nodes)]);
      for (const [id, messages] of publishes) {
        await subscribed(id);
        for (const [channel, message] of messages) {
          await client.publish(channel, message);
        }
      }
      await expectOk(ids);
    }
  );

  it(
    "xreadgroup maps the reply to the same messages (object, flat, resp3, pending, deleted)",
    T,
    async () => {
      const group = "grp";
      const rows = [
        // [id, config, obj, topic id, entries as [id, fields], pending (read before), expected]
        ["xrg-obj", "config1", true, ">", [["1-0", ["field1", "val1", "field2", "val2"]]], false],
        [
          "xrg-resp3",
          "cfg-resp3",
          true,
          ">",
          [["1-0", ["field1", "val1", "field2", "val2"]]],
          false,
        ],
        ["xrg-flat", "config1", false, ">", [["1-0", ["k", "v"]]], false],
        ["xrg-deleted", "config1", false, "0", [["1-0", ["k", "v"]]], true],
      ];
      const nodes = [];
      for (const [id, server, obj, from, entries, pending] of rows) {
        const stream = `${P}${id}`;
        await client.del(stream);
        await client.xgroup("CREATE", stream, group, "0", "MKSTREAM");
        for (const [entry, fields] of entries) {
          await client.xadd(stream, entry, ...fields);
        }
        let payload;
        if (pending) {
          // 3.0.0 sent payload null for a pending entry that XDEL removed.
          await client.xreadgroup("GROUP", group, "consumer-1", "STREAMS", stream, ">");
          await client.xdel(stream, entries[0][0]);
          payload = { stream, messageId: entries[0][0], payload: null, deleted: true };
        } else {
          const fields = entries[0][1];
          const body = obj ? {} : fields;
          for (let i = 0; obj && i < fields.length; i += 2) {
            body[fields[i]] = fields[i + 1];
          }
          payload = { stream, messageId: entries[0][0], payload: body };
        }
        nodes.push(
          inNode(id, "xreadgroup", `${stream}:${from}`, {
            obj,
            server,
            groupname: group,
            consumername: "consumer-1",
          }),
          seqCheck(id, [payload]),
          debug(`d-${id}`)
        );
      }
      await nr.deploy([
        CONFIG,
        redisConfigNode("cfg-resp3", "Resp3", { replyMapping: "resp3" }),
        ...flow(nodes),
      ]);
      await expectOk(rows.map(([id]) => id));
    }
  );

  it(
    "xreadgroup replays 250 pending entries once, in order, then follows new ones",
    T,
    async () => {
      const stream = `${P}replay`;
      const group = "grp";
      await client.del(stream);
      await client.xgroup("CREATE", stream, group, "0", "MKSTREAM");
      const pipe = client.pipeline();
      for (let i = 0; i < 250; i++) {
        pipe.xadd(stream, `${i + 1}-0`, "n", String(i));
      }
      await pipe.exec();
      await client.xreadgroup("GROUP", group, "consumer-1", "COUNT", 1000, "STREAMS", stream, ">");
      await client.xdel(stream, "11-0"); // index 10: a deleted pending entry
      await nr.deploy([
        CONFIG,
        ...flow(
          inNode("replay", "xreadgroup", `${stream}:0`, {
            obj: true,
            groupname: group,
            consumername: "consumer-1",
          }),
          {
            id: "replay-chk",
            type: "function",
            outputs: 1,
            libs: [],
            func: `const n = context.get("n") || 0;
if (context.get("bad")) { return null; }
let want;
if (n === 251) { want = { stream: ${JSON.stringify(stream)}, messageId: "252-0", payload: { n: "end" } }; }
else if (n === 250) { want = { stream: ${JSON.stringify(stream)}, messageId: "251-0", payload: { n: "live" } }; }
else if (n === 10) { want = { stream: ${JSON.stringify(stream)}, messageId: "11-0", payload: null, deleted: true }; }
else { want = { stream: ${JSON.stringify(stream)}, messageId: (n + 1) + "-0", payload: { n: String(n) } }; }
const got = {};
for (const k of Object.keys(msg)) { if (k !== "_msgid") { got[k] = msg[k]; } }
if (JSON.stringify(got) !== JSON.stringify(want)) {
  context.set("bad", true);
  return { payload: { ok: false, detail: "#" + n + " got " + JSON.stringify(got) + " want " + JSON.stringify(want) } };
}
context.set("n", n + 1);
if (n === 249) { return { payload: { stage: "replayed" } }; }
return n === 251 ? { payload: { ok: true } } : null;`,
            wires: [["d-replay"]],
          },
          debug("d-replay")
        ),
      ]);
      const replayed = await nr.waitFor("debug", (d) => d.id === "d-replay");
      assert.deepEqual(replayed.data.msg.payload, { stage: "replayed" });
      await client.xadd(stream, "251-0", "n", "live");
      // the end marker is the barrier: ok only if exactly the 251 deliveries before it arrived,
      // each once and in order (a duplicate or extra delivery mismatches and reports ok:false)
      await client.xadd(stream, "252-0", "n", "end");
      await expectOk(["replay"]);
    }
  );

  it("xreadgroup reads a 10,000-entry backlog in order with COUNT 100", T, async () => {
    const stream = `${P}backlog`;
    const group = "grp";
    await client.del(stream);
    await client.xgroup("CREATE", stream, group, "0", "MKSTREAM");
    const pipe = client.pipeline();
    for (let i = 1; i <= 10_000; i++) {
      pipe.xadd(stream, `${i}-0`, "n", String(i));
    }
    await pipe.exec();
    const calls = async () => {
      const line = (await client.info("commandstats")).match(/cmdstat_xreadgroup:calls=(\d+)/);
      return line ? Number(line[1]) : 0;
    };
    const before = await calls();
    await nr.deploy([
      CONFIG,
      ...flow(
        inNode("backlog", "xreadgroup", `${stream}:>`, {
          groupname: group,
          consumername: "consumer-1",
        }),
        {
          id: "backlog-chk",
          type: "function",
          outputs: 1,
          libs: [],
          func: `if (context.get("bad")) { return null; }
const n = context.get("n") || 0;
const want = { stream: ${JSON.stringify(stream)}, messageId: (n + 1) + "-0", payload: ["n", String(n + 1)] };
const got = {};
for (const k of Object.keys(msg)) { if (k !== "_msgid") { got[k] = msg[k]; } }
if (JSON.stringify(got) !== JSON.stringify(want)) {
  context.set("bad", true);
  return { payload: { ok: false, detail: "#" + n + " got " + JSON.stringify(got) } };
}
context.set("n", n + 1);
return n === 9999 ? { payload: { ok: true } } : null;`,
          wires: [["d-backlog"]],
        },
        debug("d-backlog")
      ),
    ]);
    await expectOk(["backlog"]);
    // 100 reads of 100 entries, then the read that blocks on ">". Every read has COUNT 100.
    const mine = (rec) => rec.args[0] === "xreadgroup" && rec.args.includes(stream);
    await mon.find(mine, { nth: 101 });
    const reads = mon.records.filter(mine);
    assert.equal(reads.length, 101);
    for (const { args } of reads) {
      assert.equal(args[args.indexOf("COUNT") + 1], "100");
    }
    // Server-wide counter, and a blocked read counts only when it ends: other specs may add
    // calls, so only the lower bound of 100 finished reads is exact.
    assert.ok((await calls()) - before >= 100, "INFO commandstats counts the reads");
  });

  it("close during a blocking read: no send, no status, the connection is gone", T, async () => {
    const list = `${P}close:list`;
    const stream = `${P}close:stream`;
    await client.del(list, stream);
    await client.xgroup("CREATE", stream, "grp", "0", "MKSTREAM");
    await nr.deploy([
      CONFIG,
      ...flow(
        inNode("close-blpop", "blpop", list),
        seqCheck("close-blpop", [{ topic: list, payload: "late" }]),
        debug("d-close-blpop"),
        inNode("close-xrg", "xreadgroup", `${stream}:>`, {
          groupname: "grp",
          consumername: "c",
        }),
        seqCheck("close-xrg", []),
        debug("d-close-xrg")
      ),
    ]);
    const reads = [
      await mon.find((r) => r.args[0] === "blpop" && r.args[1] === list),
      await mon.find((r) => r.args[0] === "xreadgroup" && r.args.includes(stream)),
    ];
    const blocked = await client.client("LIST");
    for (const { source } of reads) {
      const line = blocked.split("\n").find((l) => l.includes(`addr=${source} `));
      assert.match(line, /flags=\w*b/, "the read is blocked on its own connection");
    }
    await quiet(["close-blpop", "d-close-blpop", "close-xrg", "d-close-xrg"], async () => {
      assert.ok(
        !(await client.client("LIST")).includes(`addr=${reads[0].source} `),
        "blocking connection is gone"
      );
      await client.rpush(list, "late");
      await client.xadd(stream, "1-0", "k", "v");
    });
    assert.equal(await client.lpop(list), "late", "the closed node did not take the item");
    assert.equal((await client.xpending(stream, "grp"))[0], 0, "nothing was delivered");
  });

  it("blpop and xreadgroup recover from a real error and keep consuming", T, async () => {
    const list = `${P}recover:list`;
    const stream = `${P}recover:stream`;
    await client.del(list, stream);
    await client.set(list, "not a list"); // BLPOP: WRONGTYPE until the key is removed
    await nr.deploy([
      CONFIG,
      ...flow(
        inNode("rec-blpop", "blpop", list),
        seqCheck("rec-blpop", [{ topic: list, payload: "after-recovery" }]),
        debug("d-rec-blpop"),
        // The group does not exist: NOGROUP until XGROUP CREATE.
        inNode("rec-xrg", "xreadgroup", `${stream}:>`, {
          obj: true,
          groupname: "grp-missing",
          consumername: "c",
        }),
        seqCheck("rec-xrg", [{ stream, messageId: "1-0", payload: { k: "after-recovery" } }]),
        debug("d-rec-xrg")
      ),
    ]);
    const retrying = (id) => (d, rec) => rec.id === id && d.text === "retrying";
    for (const id of ["rec-blpop", "rec-xrg"]) {
      const hit = await nr.waitFor("status", retrying(id));
      assert.equal(hit.data.fill, "yellow");
    }
    await nr.waitFor("log", (l) => /redis-in blpop error, retrying: WRONGTYPE/.test(l));
    // docs/TROUBLESHOOTING.md tells users to look for this warning.
    await nr.waitFor("log", (l) => /Consumer group "grp-missing" not found.*XGROUP CREATE/.test(l));
    await client.del(list);
    await client.rpush(list, "after-recovery");
    await client.xgroup("CREATE", stream, "grp-missing", "$", "MKSTREAM");
    await client.xadd(stream, "1-0", "k", "after-recovery");
    await expectOk(["rec-blpop", "rec-xrg"]);
    // Status is restored before send(); the stale "retrying" must be replaced by "connected".
    for (const id of ["rec-blpop", "rec-xrg"]) {
      await nr.waitFor("status", (d, rec) => rec.id === id && d.text === "connected", {
        sequence: [retrying(id)],
      });
    }
  });

  it("closing during a retry backoff stops the loop cleanly", T, async () => {
    const list = `${P}backoff:list`;
    const stream = `${P}backoff:stream`;
    await client.set(list, "not a list");
    await client.set(stream, "not a stream"); // XREADGROUP: WRONGTYPE, not NOGROUP
    await nr.deploy([
      CONFIG,
      ...flow(
        inNode("backoff", "blpop", list),
        seqCheck("backoff", []),
        debug("d-backoff"),
        inNode("backoff-xrg", "xreadgroup", `${stream}:>`, { groupname: "g", consumername: "c" }),
        seqCheck("backoff-xrg", []),
        debug("d-backoff-xrg")
      ),
    ]);
    await nr.waitFor("log", (l) => /redis-in xreadgroup error, retrying: WRONGTYPE/.test(l));
    for (const id of ["backoff", "backoff-xrg"]) {
      await nr.waitFor("status", (d, rec) => rec.id === id && d.text === "retrying");
    }
    // A crash on an unhandled rejection would end Node-RED: the canary then times out.
    await quiet(["backoff", "d-backoff", "backoff-xrg", "d-backoff-xrg"], async () => {});
  });

  it(
    "validates topic and timeout before connecting, and sends the timeout it was given",
    T,
    async () => {
      const connectionNames = [];
      const invalid = [
        // [id, command, topic, timeout, error text, status text]
        [
          "bad-topic",
          "xreadgroup",
          "no-colon-here",
          0,
          /Topic.*\(got "no-colon-here"\)/,
          "invalid topic",
        ],
        ["bad-absent", "xreadgroup", undefined, 0, /Topic.*\(got ""\)/, "invalid topic"],
        ["bad-abc", "blpop", `${P}bad:abc`, "abc", /Timeout.*\(got "abc"\)/, "invalid timeout"],
        ["bad-neg", "blpop", `${P}bad:neg`, "-1", /Timeout.*\(got "-1"\)/, "invalid timeout"],
      ];
      // [id, timeout (undefined: property absent), BLPOP timeout argument the node must send]
      const valid = [
        ["ok-absent", undefined, "0"],
        ["ok-empty", "", "0"],
        ["ok-zero", 0, "0"],
        ["ok-fraction", "0.5", "0.5"],
      ];
      const configs = [];
      const nodes = [];
      for (const [id, command, topic, timeout] of invalid) {
        const node = inNode(id, command, topic, {
          server: `cfg-${id}`,
          groupname: "g",
          consumername: "c",
          timeout,
        });
        nodes.push(node, debug(`${id}-chk`));
        configs.push(redisConfigNode(`cfg-${id}`, id, { connectionName: `t4in-${id}` }));
        connectionNames.push(`t4in-${id}`);
      }
      for (const [id, timeout] of valid) {
        const node = inNode(id, "blpop", `${P}timeout:${id}`, { server: `cfg-${id}`, timeout });
        if (timeout === undefined) {
          delete node.timeout;
        }
        nodes.push(node, debug(`${id}-chk`));
        configs.push(redisConfigNode(`cfg-${id}`, id, { connectionName: `t4in-${id}` }));
      }
      await nr.deploy([CONFIG, ...configs, ...flow(nodes)]);
      for (const [id, , , , error, text] of invalid) {
        await nr.waitFor("error", (l) => error.test(l));
        const hit = await nr.waitFor("status", (d, rec) => rec.id === id && d.text === text);
        assert.equal(hit.data.fill, "red");
      }
      for (const [id, , sent] of valid) {
        const rec = await mon.find(
          (r) => r.args[0] === "blpop" && r.args[1] === `${P}timeout:${id}`
        );
        assert.equal(rec.args[2], sent, id);
      }
      // The valid nodes connected, so a connection for an invalid one would have shown up too.
      const names = (await client.client("LIST")).match(/name=\S+/g);
      for (const [id] of valid) {
        assert.ok(names.includes(`name=t4in-${id}`), `${id} connected`);
      }
      for (const name of connectionNames) {
        assert.ok(!names.includes(`name=${name}`), `${name} must not connect`);
      }
    }
  );

  it("reports a refused SUBSCRIBE and PSUBSCRIBE instead of staying green", T, async () => {
    await client.acl(
      "SETUSER",
      NOSUB_USER,
      "on",
      ">nosub-pass",
      "~*",
      "&*",
      "+@all",
      "-subscribe",
      "-psubscribe"
    );
    await nr.deploy([
      CONFIG,
      redisConfigNode("config-nosub", "NoSub", { username: NOSUB_USER, password: "nosub-pass" }),
      ...flow(
        inNode("denied-sub", "subscribe", `${P}denied`, { server: "config-nosub" }),
        debug("denied-sub-chk"),
        inNode("denied-psub", "psubscribe", `${P}denied:*`, { server: "config-nosub" }),
        debug("denied-psub-chk")
      ),
    ]);
    await nr.waitFor("error", (l) => /NOPERM/i.test(l));
    for (const id of ["denied-sub", "denied-psub"]) {
      const hit = await nr.waitFor("status", (d, rec) => rec.id === id && d.fill === "red");
      assert.match(hit.data.text, /subscribe/i);
    }
  });

  it("subscribe keeps delivering after its connection is killed", T, async () => {
    const channel = `${P}reconnect`;
    await nr.deploy([
      CONFIG,
      ...flow(
        inNode("reconnect", "subscribe", channel),
        seqCheck("reconnect", [{ topic: channel, payload: "after-kill" }]),
        debug("d-reconnect")
      ),
    ]);
    await subscribed("reconnect");
    const first = await mon.find((r) => r.args[0] === "subscribe" && r.args[1] === channel);
    const cursor = nr.mark();
    assert.equal(await client.client("KILL", "ADDR", first.source), 1);
    await nr.waitFor("status", (d, rec) => rec.id === "reconnect" && d.text === "connected", {
      after: cursor,
      sequence: [(d, rec) => rec.id === "reconnect" && d.text === "reconnecting"],
    });
    // ioredis resubscribes on the new socket; the SUBSCRIBE record proves it is registered.
    await mon.find(
      (r) => r.args[0] === "subscribe" && r.args[1] === channel && r.source !== first.source
    );
    await client.publish(channel, "after-kill");
    await expectOk(["reconnect"]);
  });
});
