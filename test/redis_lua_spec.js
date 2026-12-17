"use strict";

// redis-lua-script on the real Node-RED harness, observed only through
// the admin API, /comms (status, Debug, Catch), the Node-RED log, a MONITOR client and direct
// Redis clients. Phase A deploys every non-destructive case once; phase B flushes the script
// cache and deletes the test function libraries once, then checks each recovery path.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { EventEmitter, on, once } = require("node:events");
const { onCommands } = require("./helpers/resp-peer");
const {
  LOCAL_TIER_ONLY,
  directRedis,
  redisConfigNode,
  redisOptions,
} = require("./helpers/deployment");
const { catchNode, complete, debug, flow, inject } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const P = "test:t4:lua:";
const CONN = "t4-lua-main";
const T = { timeout: 30_000 };
const GET = "return redis.call('GET', KEYS[1])";

// MONITOR records as arrays of strings. wait() checks the history after `after`, then live
// records; sync() runs ECHO on `probe` and waits for it, so every earlier command is recorded.
function startMonitor(probe) {
  const records = [];
  const bus = new EventEmitter();
  const client = directRedis({ monitor: true, maxRetriesPerRequest: 0 });
  client.on("monitor", (time, args) => {
    records.push(args.map(String));
    bus.emit("record");
  });
  const wait = async (predicate, after = 0, ms = 10_000) => {
    const live = on(bus, "record", { signal: AbortSignal.timeout(ms) });
    try {
      let hit = records.slice(after).find(predicate);
      if (hit) {
        return hit;
      }
      for await (const _ of live) {
        hit = records.slice(after).find(predicate);
        if (hit) {
          return hit;
        }
      }
    } catch (err) {
      if (err.name === "AbortError") {
        throw new Error("the expected MONITOR record never arrived");
      }
      throw err;
    } finally {
      await live.return();
    }
  };
  let syncs = 0;
  return {
    client,
    mark: () => records.length,
    wait,
    async sync() {
      const token = `sync:${++syncs}`;
      await probe.call("ECHO", token);
      await wait((r) => r[0].toLowerCase() === "echo" && r[1] === token);
    },
    // lower-case command names of every record that carries `marker` as an argument
    cmds: (marker) => records.filter((r) => r.includes(marker)).map((r) => r[0].toLowerCase()),
    // FUNCTION LOAD records for `library` from index `from`
    loads: (library, from = 0) =>
      records
        .slice(from)
        .filter(
          (r) =>
            r[0].toLowerCase() === "function" &&
            r[1].toLowerCase() === "load" &&
            r.some((a) => a.startsWith(`#!lua name=${library}\\n`))
        ).length,
  };
}

// Every library that this spec creates. Cleanup deletes only these names.
const TEST_LIBRARIES = new Set();
const lib = (name, fn, body, flags) => {
  TEST_LIBRARIES.add(name);
  return `#!lua name=${name}\nredis.register_function{function_name='${fn}', callback=function(keys, args) ${body} end${flags ? `, flags={'${flags}'}` : ""}}`;
};
// FUNCTION FLUSH would also delete the libraries of other users of a shared server.
async function deleteTestLibraries(probe) {
  for (const entry of await probe.function("LIST")) {
    if (TEST_LIBRARIES.has(entry[1])) await probe.function("DELETE", entry[1]);
  }
}
const GET_FN = "return redis.call('GET', keys[1])";

const luaNode = (id, over = {}, server = "cfg") => ({
  id: `lua-${id}`,
  type: "redis-lua-script",
  server,
  name: id,
  mode: "script",
  readonly: false,
  stored: false,
  keyval: 0,
  func: "return 1",
  fname: "",
  block: false,
  wires: [["dbg-ok"]],
  ...over,
});

// Phase A: one case per row. `key: true` seeds K(id) with `want` and passes it as KEYS[1]. The
// trailing ARGV "m:<id>" lets MONITOR attribute each command to its row. `cmds` is the exact
// Redis command sequence the node sends for that row.
const OK_ROWS = [
  {
    id: "stored",
    node: { stored: true, func: "return 'stored-ok'" },
    want: "stored-ok",
    cmds: ["evalsha"],
  },
  {
    id: "storedro",
    node: { stored: true, readonly: true, keyval: 1, func: GET },
    key: true,
    want: "sha-value",
    cmds: ["evalsha_ro"],
  },
  {
    id: "evalro",
    node: { readonly: true, keyval: 1, func: GET },
    key: true,
    want: "ro-value",
    cmds: ["eval_ro"],
  },
  { id: "strfalse", node: { readonly: "false", func: "return 1" }, want: 1, cmds: ["eval"] },
  {
    id: "blkscript",
    node: { block: true, keyval: 1, func: GET },
    key: true,
    want: "block-value",
    cmds: ["eval"],
  },
  {
    id: "fcall",
    fn: [GET_FN],
    node: { mode: "function", keyval: 1 },
    key: true,
    want: "fn-value",
    cmds: ["fcall"],
  },
  {
    id: "fcallro",
    fn: [GET_FN, "no-writes"],
    node: { mode: "function", readonly: true, keyval: 1 },
    key: true,
    want: "ro-fn-value",
    cmds: ["fcall_ro"],
  },
  {
    id: "blkfn",
    fn: [GET_FN],
    node: { mode: "function", block: true, keyval: 1 },
    key: true,
    want: "block-fn-value",
    cmds: ["fcall"],
  },
];
// Error rows: the Catch node receives msg.error. `key` rows also assert the key was INCR'd once.
const INCR_FN =
  "redis.call('INCR', keys[1]); return redis.error_reply('helper function not found')";
const ERR_ROWS = [
  {
    id: "faux",
    fn: [INCR_FN],
    node: { mode: "function", keyval: 1 },
    once: true,
    error: /function not found/i,
    cmds: ["fcall"],
  },
  {
    id: "anchored",
    node: {
      stored: true,
      keyval: 1,
      func: "redis.call('INCR', KEYS[1])\nreturn redis.error_reply('script cache NOSCRIPT lookup failed')",
    },
    once: true,
    error: /NOSCRIPT lookup failed/,
    cmds: ["evalsha"],
  },
  {
    id: "prefix",
    fn: ["redis.call('INCR', keys[1]); return redis.error_reply('ERR Function not found here')"],
    node: { mode: "function", keyval: 1 },
    once: true,
    error: /Function not found here/,
    cmds: ["fcall"],
  },
  {
    id: "noscript",
    node: {
      stored: true,
      keyval: 1,
      func: "redis.call('INCR', KEYS[1])\nreturn redis.error_reply('NOSCRIPT business error')",
    },
    once: true,
    error: /NOSCRIPT business error/,
    cmds: ["evalsha"],
  },
  { id: "nofname", fn: [GET_FN], node: { mode: "function", fname: "" }, error: /function name/i },
  {
    id: "nosrc",
    node: { mode: "function", func: "", fname: "whatever" },
    error: /library source/i,
  },
  // keyval > 0 needs the keys as an array: a string payload is rejected before Redis
  { id: "notarray", node: { keyval: 1, func: GET }, payload: "a-string", error: /not Array/ },
];
// Phase B rows: after phase A, the script cache is flushed and the test libraries are deleted.
const B_ROWS = [
  {
    id: "nos",
    node: { stored: true, keyval: 1, func: GET },
    want: "nos-value",
    cmds: ["evalsha", "eval"],
  },
  {
    id: "nosro",
    node: { stored: true, readonly: true, keyval: 1, func: GET },
    want: "nosro-value",
    cmds: ["evalsha_ro", "eval_ro"],
  },
  {
    id: "rec",
    fn: [GET_FN],
    node: { mode: "function", keyval: 1 },
    want: "rec-value",
    cmds: ["fcall", "fcall"],
  },
];
const COAL_FN = "return redis.call('INCR', keys[1])";

const keyOf = (id) => `${P}${id}`;
const marker = (id) => `m:${id}`;
// Rows with fn: [body, flags] register library t4lua<id> with function <id>fn.
const withFn = (row) =>
  row.fn
    ? {
        ...row,
        node: {
          ...row.node,
          func: lib(`t4lua${row.id}`, `${row.id}fn`, ...row.fn),
          fname: row.node.fname ?? `${row.id}fn`,
        },
      }
    : row;

const A_NODES = [...OK_ROWS, ...ERR_ROWS].map(withFn);
const B_NODES = B_ROWS.map(withFn);
const COAL_NODE = luaNode("coal", {
  mode: "function",
  keyval: 1,
  func: lib("t4luacoal", "coalfn", COAL_FN),
  fname: "coalfn",
});

function rowChain(row) {
  const payload = row.payload ?? [...(row.node.keyval ? [keyOf(row.id)] : []), marker(row.id)];
  // a distinct body per row: scripts with equal bodies share one SHA1 and one cache entry
  const node = row.node.func === GET ? { ...row.node, func: `${GET} -- ${row.id}` } : row.node;
  return [inject(`inj-${row.id}`, payload, [`lua-${row.id}`], row.id), luaNode(row.id, node)];
}

describe("redis-lua-script on the real Node-RED harness", () => {
  let nr;
  let probe;
  let mon;

  const cfg = () => redisConfigNode("cfg", "Local", { connectionName: CONN });
  const result = async (id) => {
    const hit = await nr.waitFor("debug", (d) => d.id === "dbg-ok" && d.msg.topic === id);
    return hit.data.msg;
  };
  const caught = (id) =>
    nr.waitFor("debug", (d) => d.id === "dbg-err" && d.msg.error?.source?.id === `lua-${id}`);
  const status = (id, text, opts) =>
    nr.waitFor("status", (d, rec) => rec.id === `lua-${id}` && d.text === text, opts);
  // History-only absence check: a 1 ms deadline fails when no matching record exists yet.
  const absent = async (kind, predicate, after) => {
    await assert.rejects(nr.waitFor(kind, predicate, { after, ms: 1 }), /timed out/);
  };

  before(async () => {
    nr = await startNodeRed();
    try {
      probe = directRedis({ commandTimeout: 10_000 });
      mon = startMonitor(probe);
      const entered = on(mon.client, "monitoring", { signal: AbortSignal.timeout(10_000) });
      for await (const _ of entered) {
        break;
      }
    } catch (err) {
      mon?.client.disconnect();
      probe?.disconnect();
      await nr.stop();
      throw err;
    }
  });

  after(async () => {
    try {
      if (probe) {
        try {
          await probe.client("UNPAUSE");
        } finally {
          const keys = await probe.keys(`${P}*`);
          if (keys.length > 0) {
            await probe.del(keys);
          }
        }
      }
    } finally {
      mon?.client.disconnect();
      probe?.disconnect();
      await nr.stop();
    }
  });

  describe("phase A: script and function rows", () => {
    const ARGV = [
      ["absent", undefined],
      ["null", null],
      ["empty", []],
      ["obj", { a: 1 }],
    ];
    before(async () => {
      for (const row of OK_ROWS.filter((r) => r.key)) {
        await probe.set(keyOf(row.id), row.want);
      }
      await probe.set(keyOf("nos"), "nos-value");
      await probe.set(keyOf("nosro"), "nosro-value");
      await probe.set(keyOf("rec"), "rec-value");
      await probe.del(
        keyOf("faux"),
        keyOf("anchored"),
        keyOf("prefix"),
        keyOf("noscript"),
        keyOf("coal")
      );
      const rows = [...A_NODES, ...B_NODES];
      await nr.deploy([
        cfg(),
        ...flow(
          rows.flatMap(rowChain),
          COAL_NODE,
          {
            id: "inj-coal",
            type: "function",
            outputs: 1,
            wires: [["lua-coal"]],
            func: `const out = []; for (let i = 0; i < 5; i++) out.push({ topic: "coal" + i, payload: ["${keyOf("coal")}", "m:coal" + i] }); return [out];`,
          },
          // ARGV shapes with keys=0 (no marker: the script counts its ARGV)
          luaNode("argv", { func: "return #ARGV" }),
          ARGV.map(([name, payload]) =>
            inject(`inj-argv-${name}`, payload, ["lua-argv"], `argv-${name}`)
          ),
          {
            id: "inj-buf",
            type: "function",
            outputs: 1,
            wires: [["lua-buf"]],
            func: "msg.topic = 'buf'; msg.payload = Buffer.from('bin-arg'); return msg;",
          },
          luaNode("buf", { func: "return {#ARGV, ARGV[1]}" }),
          // configuration and load failures
          luaNode("badstored", { stored: true, func: "this is not ( valid lua" }),
          luaNode("badfn", {
            mode: "function",
            func: "#!lua name=t4luabad\nthis is not lua",
            fname: "x",
          }),
          catchNode("catch", null, ["dbg-err"]),
          debug("dbg-ok"),
          debug("dbg-err")
        ),
      ]);
      const loaded = [
        "stored",
        "storedro",
        "fcall",
        "fcallro",
        "blkfn",
        "faux",
        "anchored",
        "nos",
        "nosro",
        "rec",
      ];
      for (const id of loaded) {
        await status(
          id,
          ["stored", "storedro", "anchored", "nos", "nosro"].includes(id)
            ? "script loaded"
            : "library loaded"
        );
      }
      await status("coal", "library loaded");
      for (const row of OK_ROWS.concat(ERR_ROWS)) {
        await nr.inject(`inj-${row.id}`);
      }
      for (const [name] of ARGV) {
        await nr.inject(`inj-argv-${name}`);
      }
      await nr.inject("inj-buf");
    });

    for (const row of OK_ROWS) {
      it(
        `${row.id}: returns ${JSON.stringify(row.want)} using ${row.cmds.join(", ")}`,
        T,
        async () => {
          assert.deepEqual((await result(row.id)).payload, row.want);
          await mon.sync();
          assert.deepEqual(mon.cmds(marker(row.id)), row.cmds);
        }
      );
    }

    for (const row of ERR_ROWS) {
      it(`${row.id}: error reaches a Catch node`, T, async () => {
        const hit = await caught(row.id);
        assert.match(hit.data.msg.error.message, row.error);
        if (row.cmds) {
          await mon.sync();
          assert.deepEqual(mon.cmds(marker(row.id)), row.cmds, "no recovery or retry ran");
        }
        if (row.once) {
          assert.equal(await probe.get(keyOf(row.id)), "1", "the script body ran exactly once");
        }
      });
    }

    it(
      "keys=0: no ARGV for an absent, null or empty payload; an object payload is rejected",
      T,
      async () => {
        for (const name of ["absent", "null", "empty"]) {
          assert.equal((await result(`argv-${name}`)).payload, 0, name);
        }
        const hit = await caught("argv");
        assert.match(hit.data.msg.error.message, /Payload is not Array/);
      }
    );

    it("keys=0: a Buffer payload is one ARGV", T, async () => {
      const { payload } = await result("buf");
      assert.equal(payload.length, 2);
      assert.equal(payload[0], 1);
      assert.equal(payload[1], "bin-arg");
    });

    it("configuration and load failures show red status", T, async () => {
      const red = async (id, text) => {
        const hit = await status(id, text);
        assert.equal(hit.data.fill, "red");
        assert.equal(hit.data.shape, "dot");
      };
      await red("nosrc", "no library source");
      await red("nofname", "missing function name");
      await red("badstored", "script not loaded");
      await red("badfn", "library not loaded");
    });

    it(
      "a failed SCRIPT LOAD and FUNCTION LOAD are logged, not only shown in the status",
      T,
      async () => {
        await nr.waitFor("error", (l) => /badstored/.test(l) && /ERR|compil/i.test(l));
        await nr.waitFor("error", (l) => /badfn/.test(l));
      }
    );

    it("block nodes own a dedicated connection; non-block nodes share one", T, async () => {
      // every row has run (the before hook awaited its status), so each connection is live
      for (const id of ["blkscript", "blkfn"]) {
        await result(id);
      }
      const list = await probe.client("LIST");
      const named = list.split("\n").filter((line) => line.includes(` name=${CONN} `));
      assert.equal(named.length, 3, `1 shared + 1 per block node, got:\n${named.join("\n")}`);
    });
  });

  describe("phase B: recovery after SCRIPT FLUSH and FUNCTION DELETE", () => {
    let base;
    let recCursor;
    before(async () => {
      base = mon.mark();
      recCursor = nr.mark();
      await probe.script("flush");
      await deleteTestLibraries(probe);
      await probe.del(keyOf("coal"));
      for (const row of B_ROWS) {
        await nr.inject(`inj-${row.id}`);
      }
      await nr.inject("inj-coal");
    });

    for (const row of B_ROWS) {
      it(
        `${row.id}: recovers and returns ${JSON.stringify(row.want)} (${row.cmds.join(", ")})`,
        T,
        async () => {
          assert.equal((await result(row.id)).payload, row.want);
          await mon.sync();
          assert.deepEqual(mon.cmds(marker(row.id)), row.cmds);
        }
      );
    }

    it(
      "function recovery reloads the library once and reports 'library loaded' again",
      T,
      async () => {
        await mon.sync();
        assert.equal(mon.loads("t4luarec", base), 1);
        // a NEW "library loaded" status of lua-rec after the cursor taken before the recovery
        await status("rec", "library loaded", { after: recCursor });
      }
    );

    it("coalesces concurrent library reloads into one FUNCTION LOAD", T, async () => {
      const seen = [];
      for (let i = 0; i < 5; i++) {
        seen.push((await result(`coal${i}`)).payload);
      }
      assert.deepEqual(
        seen.sort((a, b) => a - b),
        [1, 2, 3, 4, 5]
      );
      await mon.sync();
      assert.equal(mon.loads("t4luacoal", base), 1, "five messages share one FUNCTION LOAD");
    });
  });

  describe("R7: a closed node starts no recovery and reports nothing late", () => {
    const CLOSE_LIB = lib("t4luaclose", "latefn", "return 1");

    it("a FUNCTION LOAD rejected after close sets no status and logs no error", T, async () => {
      const flows = (withLate) => [
        cfg(),
        ...flow(
          inject("inj-ping", [], ["first"]),
          {
            id: "first",
            type: "redis-command",
            server: "cfg",
            command: "PING",
            topic: "",
            params: "[]",
            wires: [["dbg-ok"]],
          },
          withLate
            ? luaNode("late", {
                mode: "function",
                func: "#!lua name=t4luaclosebad\nthis is not lua",
                fname: "latefn",
                wires: [[]],
              })
            : [],
          debug("dbg-ok")
        ),
      ];
      // CLIENT PAUSE holds the load on the shared connection while the node closes
      await probe.client("PAUSE", 10_000, "WRITE");
      try {
        await nr.deploy(flows(true));
        await nr.waitFor("status", (d, rec) => rec.id === "first" && d.text === "connected");
        await nr.deploy(flows(false), "nodes"); // closes only the Lua node; the connection stays
        const cursor = nr.mark();
        const from = mon.mark();
        await probe.client("UNPAUSE");
        await mon.wait(
          (r) => r[0].toLowerCase() === "function" && r.some((a) => a.includes("t4luaclosebad")),
          from
        );
        await nr.inject("inj-ping");
        await nr.waitFor("debug", (d) => d.id === "dbg-ok", { after: cursor }); // follows the load reply
        await absent(
          "status",
          (d, rec) => rec.id === "lua-late" && Object.keys(d).length > 0,
          cursor
        );
        await absent("error", (l) => /late/.test(l), cursor);
      } finally {
        await probe.client("UNPAUSE");
      }
    });

    it("a node retired while its reply is held sends and throws nothing late", T, async () => {
      const KEY = P + "late:str";
      const keyed = (id, node) => ({ ...node, id, wires: [["dbg-x"]] });
      const cmd = (id, command, params) =>
        keyed(id, { type: "redis-command", server: "cfg", command, topic: "", params });
      const retiring = [
        luaNode("late-ok", {
          keyval: 1,
          func: "return redis.call('SET', KEYS[1], 'v')",
          wires: [["dbg-x"]],
        }),
        luaNode("late-err", {
          keyval: 1,
          func: "return redis.call('LPUSH', KEYS[1], 'x')",
          wires: [["dbg-x"]],
        }),
        cmd("cmd-ok", "SET", '"v"'),
        cmd("cmd-err", "LPUSH", '"x"'),
        keyed("out-ok", {
          type: "redis-out",
          server: "cfg",
          command: "rpush",
          topic: KEY + ":list",
          obj: false,
        }),
        keyed("out-err", {
          type: "redis-out",
          server: "cfg",
          command: "lpush",
          topic: KEY,
          obj: false,
        }),
      ];
      const ids = retiring.map((n) => n.id);
      const flows = (withRetiring) => [
        cfg(),
        ...flow(
          ids.map((id) => inject(`inj-${id}`, id.startsWith("lua") ? [KEY] : "x", [id], KEY)),
          inject("inj-sib", [], ["sib"]),
          {
            id: "sib",
            type: "redis-command",
            server: "cfg",
            command: "PING",
            topic: "",
            params: "[]",
            wires: [["dbg-sib"]],
          },
          withRetiring ? retiring : [],
          catchNode("catch", null, ["dbg-err"]),
          complete("done", ids, ["dbg-x"]), // a retired node must not complete either
          debug("dbg-x"),
          debug("dbg-sib"),
          debug("dbg-err")
        ),
      ];
      await probe.set(KEY, "v");
      await nr.deploy(flows(true));
      await nr.waitFor("status", (d, rec) => rec.id === "sib" && d.text === "connected");
      // CLIENT PAUSE WRITE holds every write reply on the connection that the sibling keeps open.
      await probe.client("PAUSE", 10_000, "WRITE");
      try {
        for (const id of ids) {
          await nr.inject(`inj-${id}`);
        }
        await nr.deploy(flows(false), "nodes"); // retires the five nodes, not the connection
        const cursor = nr.mark();
        await probe.client("UNPAUSE");
        await nr.inject("inj-sib");
        // PING replies after the held replies, so every late reply has run by now.
        await nr.waitFor("debug", (d) => d.id === "dbg-sib", { after: cursor });
        const late = nr
          .history(cursor)
          .filter(
            (r) =>
              (r.kind === "debug" && r.id !== "dbg-sib") ||
              (r.kind === "log" && /\[error\]/.test(r.data))
          );
        assert.deepEqual(
          late.map((r) => [r.kind, r.id, r.data.msg?.topic ?? r.data]),
          []
        );
      } finally {
        await probe.client("UNPAUSE");
        await probe.del(KEY, KEY + ":list");
      }
    });

    it("closing while FCALL is in flight does not recover the library", T, async () => {
      await nr.deploy([
        cfg(),
        ...flow(
          inject("inj-m1", ["m1"], ["lua-late"], "m1"),
          luaNode("late", {
            mode: "function",
            func: CLOSE_LIB,
            fname: "latefn",
            block: true,
            wires: [[]],
          }),
          catchNode("catch", null, ["dbg-err"]),
          complete("done", ["lua-late"], ["dbg-err"]),
          inject("inj-mark", [], ["dbg-mark"]),
          debug("dbg-mark"),
          debug("dbg-err")
        ),
      ]);
      await status("late", "library loaded");
      await deleteTestLibraries(probe);
      // The FCALL, and the QUIT of the close behind it, wait on the paused connection.
      await probe.client("PAUSE", 10_000, "WRITE");
      try {
        await nr.inject("inj-m1");
        const cursor = nr.mark();
        const deployed = new EventEmitter();
        const finished = on(deployed, "done", { signal: AbortSignal.timeout(20_000) });
        const redeploy = async () => {
          try {
            await nr.deploy(
              [
                cfg(),
                ...flow(
                  catchNode("catch", null, ["dbg-err"]),
                  complete("done", ["lua-late"], ["dbg-err"]),
                  inject("inj-mark", [], ["dbg-mark"]),
                  debug("dbg-mark"),
                  debug("dbg-err")
                ),
              ],
              "nodes"
            );
            deployed.emit("done", { ok: true });
          } catch (err) {
            deployed.emit("done", { ok: false, err });
          }
        };
        redeploy(); // not awaited: the close waits for the paused connection
        // close() clears the status first, so the node is closed when this record arrives
        await nr.waitFor(
          "status",
          (d, rec) => rec.id === "lua-late" && Object.keys(d).length === 0,
          { after: cursor }
        );
        await probe.client("UNPAUSE");
        for await (const [r] of finished) {
          if (!r.ok) {
            throw r.err;
          }
          break;
        }
        // /comms batches its records: a later Debug marker arrives after every earlier record.
        await nr.inject("inj-mark");
        await nr.waitFor("debug", (d) => d.id === "dbg-mark", { after: cursor });
        await absent(
          "status",
          (d, rec) => rec.id === "lua-late" && d.text === "library loaded",
          cursor
        );
        // The held FCALL failed, but the node was closed: no Catch and no Complete record.
        await absent("debug", (d) => d.id === "dbg-err", cursor);
      } finally {
        await probe.client("UNPAUSE");
      }
    });
  });

  describe("R7b: a stalled library reload ends at a deadline", () => {
    // A proxy to the real Redis. After arm(), the first FUNCTION LOAD starts holding: every reply
    // from Redis waits in a buffer until release(). The commands themselves still go through.
    async function loadHoldingProxy() {
      const events = new EventEmitter();
      const sockets = new Set();
      const buffered = [];
      let armed = false;
      let holding = false;
      const server = net.createServer((client) => {
        const upstream = net.connect(redisOptions().port, redisOptions().host);
        sockets.add(client).add(upstream);
        for (const s of [client, upstream]) {
          s.on("error", () => {});
        }
        client.on("close", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
        upstream.on("data", (buf) => {
          if (holding) {
            buffered.push({ client, buf });
          } else {
            client.write(buf);
          }
        });
        onCommands(client, (words, _, raw) => {
          if (armed && words[0] === "function" && words[1] === "load") {
            armed = false;
            holding = true;
            events.emit("held");
          }
          upstream.write(raw);
        });
      });
      server.listen(0, "127.0.0.1");
      try {
        await once(server, "listening", { signal: AbortSignal.timeout(10_000) });
      } catch (err) {
        server.close();
        throw err;
      }
      return {
        port: server.address().port,
        events,
        arm() {
          armed = true;
        },
        release() {
          armed = false;
          holding = false;
          for (const { client, buf } of buffered.splice(0)) {
            client.write(buf);
          }
        },
        close() {
          for (const s of sockets) {
            s.destroy();
          }
          server.close();
        },
      };
    }

    it(
      "a reload whose FUNCTION LOAD never answers fails the input at the deadline",
      {
        timeout: 40_000,
        skip: LOCAL_TIER_ONLY,
      },
      async () => {
        const proxy = await loadHoldingProxy();
        try {
          await nr.deploy([
            redisConfigNode("cfg-px", "Px", {
              host: "127.0.0.1",
              port: proxy.port,
              connectionName: "t4-lua-px",
            }),
            ...flow(
              inject("inj-held", [], ["lua-held"], "held"),
              luaNode(
                "held",
                {
                  mode: "function",
                  readonly: true,
                  func: lib("t4luaheld", "heldfn", "return 1", "no-writes"),
                  fname: "heldfn",
                  wires: [["dbg-ok"]],
                },
                "cfg-px"
              ),
              catchNode("catch", null, ["dbg-err"]),
              debug("dbg-ok"),
              debug("dbg-err")
            ),
          ]);
          await status("held", "library loaded");
          await deleteTestLibraries(probe);
          proxy.arm();
          const held = on(proxy.events, "held", { signal: AbortSignal.timeout(10_000) });
          const cursor = nr.mark();
          await nr.inject("inj-held"); // FCALL_RO fails, then the reload's FUNCTION LOAD is held
          for await (const _ of held) {
            break; // the proxy holds FUNCTION LOAD: the Catch record below is the deadline
          }
          const hit = await nr.waitFor("debug", (d) => d.id === "dbg-err", {
            after: cursor,
            ms: 30_000,
          });
          assert.equal(hit.data.msg.error.source.id, "lua-held");
          assert.match(hit.data.msg.error.message, /aborted/i);
        } finally {
          try {
            proxy.release();
            await nr.deploy([]);
          } finally {
            proxy.close();
          }
        }
      }
    );
  });

  describe("shared connection: status fan-out runs each Lua node's load", () => {
    const FAN = "t4-lua-fan";
    const fanCfg = () => redisConfigNode("cfg-fan", "Fan", { connectionName: FAN });
    const fanLua = (id, name) =>
      luaNode(
        id,
        {
          mode: "function",
          func: lib(name, `${name}fn`, "return 1"),
          fname: `${name}fn`,
          wires: [[]],
        },
        "cfg-fan"
      );
    const sharedIds = async () =>
      (await probe.client("LIST"))
        .split("\n")
        .filter((line) => line.includes(` name=${FAN} `))
        .map((line) => line.match(/^id=(\d+)/)[1]);
    const libraries = async () => (await probe.function("list")).map((l) => l[1]);

    it("two Lua nodes on one client both reload their library after CLIENT KILL", T, async () => {
      await nr.deploy([fanCfg(), ...flow(fanLua("fan-a", "t4fana"), fanLua("fan-b", "t4fanb"))]);
      await status("fan-a", "library loaded");
      await status("fan-b", "library loaded");
      const ids = await sharedIds();
      assert.equal(ids.length, 1, "both nodes use one connection");
      await deleteTestLibraries(probe);
      const cursor = nr.mark();
      await probe.client("KILL", "ID", ids[0]);
      for (const id of ["fan-a", "fan-b"]) {
        await status(id, "library loaded", {
          after: cursor,
          sequence: [(d) => d.text === "reconnecting"],
        });
      }
      const libs = await libraries();
      assert.ok(libs.includes("t4fana") && libs.includes("t4fanb"), `reloaded: ${libs}`);
      const after = await sharedIds();
      assert.equal(after.length, 1);
      assert.notEqual(after[0], ids[0], "the one connection reconnected");
    });

    it("a Lua node that joins a ready shared client loads its library", T, async () => {
      await nr.deploy([fanCfg(), ...flow(fanLua("fan-a", "t4fanjoina"))]);
      await status("fan-a", "library loaded");
      const ids = await sharedIds();
      assert.equal(ids.length, 1);
      await deleteTestLibraries(probe);
      // Deploy only the new node: the config and fan-a keep their ready connection.
      await nr.deploy(
        [fanCfg(), ...flow(fanLua("fan-a", "t4fanjoina"), fanLua("fan-late", "t4fanjoinb"))],
        "nodes"
      );
      await status("fan-late", "library loaded");
      const libs = await libraries();
      assert.ok(libs.includes("t4fanjoinb"), "the new node loaded its library");
      assert.ok(!libs.includes("t4fanjoina"), "fan-a kept its connection and did not reload");
      assert.deepEqual(await sharedIds(), ids, "the new node joined the same connection");
    });

    it(
      "a partial deploy keeps the shared client for one remaining user and releases it with the last",
      T,
      async () => {
        await nr.deploy([
          fanCfg(),
          ...flow(fanLua("fan-rm-a", "t4fanrma"), fanLua("fan-rm-b", "t4fanrmb")),
        ]);
        await status("fan-rm-a", "library loaded");
        await status("fan-rm-b", "library loaded");
        const ids = await sharedIds();
        assert.equal(ids.length, 1);
        await nr.deploy([fanCfg(), ...flow(fanLua("fan-rm-a", "t4fanrma"))], "nodes");
        assert.deepEqual(await sharedIds(), ids, "removing one user keeps the same client");
        await nr.deploy([fanCfg()], "nodes");
        assert.deepEqual(await sharedIds(), [], "removing the last user closes the connection");
      }
    );
  });
});
