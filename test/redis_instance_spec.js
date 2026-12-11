"use strict";
// redis-instance: the client lives in flow/global context, close sets it to null, and the
// context-store rule (a memory store is fine; a file-backed default is replaced by a memory
// store or refused). Each context-storage layout needs its own Node-RED settings, so each
// group below starts its own Node-RED child.
// Not covered: a settings.js that passes a require()d store module object (the harness writes
// its settings as JSON, so a function cannot be passed).
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { watch } = require("node:fs");
const { on } = require("node:events");
const os = require("node:os");
const path = require("node:path");
const { redisConfigNode } = require("./helpers/deployment");
const { check, debug, flow, inject } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const T = { timeout: 30_000 };
// On an auth deployment the real password is the credential to look for; without auth,
// ioredis ignores an extra password, so a sentinel value works.
const SENTINEL = process.env.REDIS_PASSWORD || "r12-sentinel-password";
const CFG = redisConfigNode("cfg", "Inst", { password: SENTINEL });
const MEMORY = { module: "memory" };
const MEMORY_MODULE = require.resolve("@node-red/runtime/lib/nodes/context/memory");
const CONTEXT_DIR = path.dirname(MEMORY_MODULE);

// Probe body: asserts where the client is (and is not) stored, and that it answers PING.
function probe(key, loc, has, not) {
  const get = (s) => `${loc}.get(${JSON.stringify(key)}, ${JSON.stringify(s)})`;
  return `const isClient = (v) => !!v && typeof v === "object" && typeof v.ping === "function";
${has.map((s) => `assert.ok(isClient(${get(s)}), "client stored in ${s}");\nassert.equal(await ${get(s)}.ping(), "PONG");`).join("\n")}
${not.map((s) => `assert.ok(!isClient(${get(s)}), "client not stored in ${s}");`).join("\n")}`;
}

// One Node-RED child per context-storage layout. `storage(dir, custom)` returns the
// contextStorage setting (undefined: Node-RED's default); each row is one redis-instance node.
// row: { name, topic, key, loc = "flow", has = [], refuse }. `not` is every other store.
function layout(title, storage, rows, extra = () => {}) {
  describe(title, { concurrency: 1 }, () => {
    let nr;
    let dir;
    let custom;
    let storeNames;
    const id = (i) => `inst-${i}`;

    const files = async () =>
      (await fs.readdir(dir, { recursive: true })).filter((f) => f.endsWith(".json"));
    const instanceNode = (i, row) => ({
      id: id(i),
      type: "redis-instance",
      server: "cfg",
      location: row.loc || "flow",
      topic: row.topic,
      name: "",
      wires: [],
    });
    const run = async (i, cursor) => {
      await nr.inject("inj-" + i);
      const hit = await nr.waitFor("debug", (d) => d.id === "dbg-" + i, { after: cursor });
      assert.deepEqual(hit.data.msg.payload, { ok: true });
    };
    const status = (nodeId, predicate) =>
      nr.waitFor("status", (d, rec) => rec.id === nodeId && predicate(d));

    before(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), "t4inst-ctx-"));
      custom = path.join(dir, "custom-store.js");
      await fs.writeFile(custom, `module.exports = require(${JSON.stringify(MEMORY_MODULE)});\n`);
      const contextStorage = storage && storage(dir, path.relative(CONTEXT_DIR, custom));
      storeNames = ["_", ...Object.keys(contextStorage || {}).filter((k) => k !== "_")];
      nr = await startNodeRed({ settings: storage ? { contextStorage } : {} });
      const nodes = [];
      rows.forEach((row, i) => {
        const has = row.has || [];
        // A string `default` is an alias of another store, not a store of its own.
        const stores = storeNames.filter(
          (s) => !(s === "default" && typeof contextStorage?.default === "string")
        );
        // "_" is the default store: it aliases the configured default, so it is not a separate store.
        const not = stores.filter((s) => s !== "_" && !has.includes(s));
        nodes.push(
          instanceNode(i, row),
          inject("inj-" + i, "go", ["chk-" + i]),
          check("chk-" + i, probe(row.key, row.loc || "flow", has, not), ["dbg-" + i]),
          debug("dbg-" + i)
        );
      });
      await nr.deploy([CFG, ...flow(nodes)]);
    });

    after(async () => {
      try {
        await nr?.stop();
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    rows.forEach((row, i) => {
      it(row.name, T, async () => {
        const cursor = nr.mark();
        if (row.refuse) {
          const refused = await status(id(i), (d) => d.fill === "red");
          assert.equal(refused.data.text, "context store refused");
          const logged = await nr.waitFor("error", (l) => l.includes(`[redis-instance:${id(i)}]`));
          assert.match(logged.data, /uses localfilesystem/);
        } else {
          await status(id(i), (d) => d.fill === "green");
        }
        await run(i, cursor);
        if (row.refuse) {
          assert.deepEqual(await files(), []);
        }
      });
    });

    extra({
      get nr() {
        return nr;
      },
      get dir() {
        return dir;
      },
      files,
      status,
    });
  });
}

// Close sets the key to null, but only when the context still holds this node's client.
// Two redis-instance nodes with the same topic: closing the first leaves the second's client.
function closeCases(store) {
  return (ctx) => {
    const deployFlow = (nodes) => ctx.nr.deploy([CFG, ...flow(nodes)], "nodes");
    const instance = (id, key) => ({
      id,
      type: "redis-instance",
      server: "cfg",
      location: "flow",
      topic: key,
      name: "",
      wires: [],
    });
    const probes = (key) => [
      inject("inj-has", "go", ["chk-has"]),
      check("chk-has", probe(key, "flow", [store], []), ["dbg-close"]),
      inject("inj-null", "go", ["chk-null"]),
      check(
        "chk-null",
        `assert.strictEqual(flow.get(${JSON.stringify(key)}, ${JSON.stringify(store)}), null);`,
        ["dbg-close"]
      ),
      debug("dbg-close"),
    ];
    const ask = async (which) => {
      const cursor = ctx.nr.mark();
      await ctx.nr.inject("inj-" + which);
      const hit = await ctx.nr.waitFor("debug", (d) => d.id === "dbg-close", { after: cursor });
      assert.deepEqual(hit.data.msg.payload, { ok: true });
    };

    it(`close clears the client from the ${store} store`, T, async () => {
      const key = "t4close";
      await ctx.nr.deploy([CFG, ...flow(instance("close-1", key), probes(key))]);
      await ctx.status("close-1", (d) => d.fill === "green");
      await ask("has");
      await deployFlow(probes(key)); // the instance node is gone; the probes stay
      await ask("null");
    });

    it("close does not clear a key that another instance owns", T, async () => {
      const key = "t4owner";
      await ctx.nr.deploy([
        CFG,
        ...flow(instance("own-1", key), instance("own-2", key), probes(key)),
      ]);
      await ctx.status("own-1", (d) => d.fill === "green");
      await ctx.status("own-2", (d) => d.fill === "green");
      await deployFlow([instance("own-2", key), ...probes(key)]);
      await ask("has");
    });
  };
}

describe("redis-instance context store", { concurrency: 5 }, () => {
  layout(
    "Node-RED default context storage",
    undefined,
    [
      {
        name: "built-in default holds the client in flow context",
        topic: "redis",
        key: "redis",
        has: ["_"],
      },
      { name: "global location", topic: "redisg", key: "redisg", loc: "global", has: ["_"] },
      { name: "qualifier memory", topic: "#:(memory)::q1", key: "q1", has: ["_"] },
      { name: "qualifier _", topic: "#:(_)::q2", key: "q2", has: ["_"] },
      { name: "qualifier of an unknown store", topic: "#:(nope)::q3", key: "q3", has: ["_"] },
    ],
    closeCases("_")
  );

  layout(
    "a _ entry naming localfilesystem, default _",
    (dir) => ({ _: file(dir), default: "_", d: file(dir) }),
    [{ name: "default _ keeps built-in memory", topic: "redis", key: "redis", has: ["_"] }]
  );

  layout("default names a memory store", (dir) => ({ d: file(dir), ram: MEMORY, default: "ram" }), [
    { name: "default alias to a memory store", topic: "redis", key: "redis", has: ["ram"] },
  ]);

  layout("default object with module memory", (dir) => ({ d: file(dir), default: MEMORY }), [
    {
      name: "default object memory beats a file store",
      topic: "redis",
      key: "redis",
      has: ["default"],
    },
  ]);

  layout(
    "memory default (first store), a file store second",
    (dir) => ({ ram: MEMORY, d: file(dir) }),
    [
      { name: "first store is the default", topic: "redis", key: "redis", has: ["ram"] },
      {
        name: "qualifier memory (not configured)",
        topic: "#:(memory)::q1",
        key: "q1",
        has: ["ram"],
      },
      { name: "qualifier _", topic: "#:(_)::q2", key: "q2", has: ["ram"] },
      { name: "qualifier of an unknown store", topic: "#:(nope)::q3", key: "q3", has: ["ram"] },
      {
        name: "qualifier naming the file store is refused",
        topic: "#:(d)::q4",
        key: "q4",
        refuse: true,
      },
    ]
  );

  layout(
    "file default with a memory fallback",
    (dir, custom) => ({
      d: file(dir),
      m1: { module: "./memory" },
      m2: { module: "memory.js" },
      m3: { module: "./memory.js" },
      custom: { module: custom },
    }),
    [
      { name: "falls back to the first memory store", topic: "redis", key: "redis", has: ["m1"] },
      { name: "qualifier m2 (memory.js)", topic: "#:(m2)::q2", key: "q2", has: ["m2"] },
      { name: "qualifier m3 (./memory.js)", topic: "#:(m3)::q3", key: "q3", has: ["m3"] },
      {
        name: "custom module store is used as named",
        topic: "#:(custom)::q4",
        key: "q4",
        has: ["custom"],
      },
      { name: "qualifier _ is refused", topic: "#:(_)::q5", key: "q5", refuse: true },
      {
        name: "qualifier of an unknown store is refused",
        topic: "#:(nope)::q6",
        key: "q6",
        refuse: true,
      },
    ],
    (ctx) => {
      closeCases("m1")(ctx);
      it("keeps the credential out of context files", T, async () => {
        // A refused node and a positive control write into the file store; nothing else may.
        await ctx.nr.deploy([
          CFG,
          ...flow(
            {
              id: "n1",
              type: "redis-instance",
              server: "cfg",
              location: "flow",
              topic: "redis",
              name: "",
              wires: [],
            },
            {
              id: "n2",
              type: "redis-instance",
              server: "cfg",
              location: "flow",
              topic: "#:(d)::other",
              name: "",
              wires: [],
            },
            inject("inj-w", "go", ["fn-w"]),
            {
              id: "fn-w",
              type: "function",
              outputs: 1,
              func: 'flow.set("t4marker", "t4-marker-value", "d"); return msg;',
              wires: [["dbg-w"]],
            },
            debug("dbg-w")
          ),
        ]);
        await ctx.status("n1", (d) => d.fill === "green");
        await ctx.status("n2", (d) => d.fill === "red");
        // The file store flushes every second (flushInterval). Watch the directory before the
        // write and inspect the files while the flow is still running: after stop, close would
        // already have cleared a client from context.
        const watcher = watch(ctx.dir, { recursive: true });
        const changes = on(watcher, "change", { signal: AbortSignal.timeout(15_000) });
        let marker = false;
        try {
          const cursor = ctx.nr.mark();
          await ctx.nr.inject("inj-w");
          await ctx.nr.waitFor("debug", (d) => d.id === "dbg-w", { after: cursor });
          const scan = async () => {
            for (const f of await ctx.files()) {
              const text = await fs.readFile(path.join(ctx.dir, f), "utf8");
              assert.ok(!text.includes(SENTINEL), `${f} holds the credential`);
              marker ||= text.includes("t4-marker-value");
            }
          };
          await scan();
          for await (const _ of changes) {
            if (marker) {
              break;
            }
            await scan();
            if (marker) {
              break;
            }
          }
        } finally {
          watcher.close();
        }
        await ctx.nr.stop();
        assert.ok(marker, "the file store was flushed: the control value is on disk");
      });
    }
  );

  layout("file default object, memory store second", (dir) => ({ default: file(dir), m: MEMORY }), [
    {
      name: "file default object falls back to the memory store",
      topic: "redis",
      key: "redis",
      has: ["m"],
    },
  ]);

  layout(
    "only file stores (default d, a file store named memory)",
    (dir) => ({ d: file(dir), memory: file(dir) }),
    [
      { name: "no memory store: refused", topic: "redis", key: "redis", refuse: true },
      {
        name: "a file store named memory is still a file store",
        topic: "#:(memory)::q1",
        key: "q1",
        refuse: true,
      },
    ]
  );

  layout(
    "file default (first store), a memory store second",
    (dir) => ({ d: file(dir), ram: MEMORY }),
    [
      { name: "qualifier naming the memory store", topic: "#:(ram)::q1", key: "q1", has: ["ram"] },
      { name: "qualifier _ is refused", topic: "#:(_)::q2", key: "q2", refuse: true },
      {
        name: "qualifier of an unknown store is refused",
        topic: "#:(nope)::q3",
        key: "q3",
        refuse: true,
      },
      {
        name: "qualifier memory (not configured) is refused",
        topic: "#:(memory)::q4",
        key: "q4",
        refuse: true,
      },
      {
        name: "qualifier naming the file store is refused",
        topic: "#:(d)::q5",
        key: "q5",
        refuse: true,
      },
    ]
  );
});

function file(dir) {
  return { module: "localfilesystem", config: { dir, flushInterval: 1 } };
}
