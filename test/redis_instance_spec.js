"use strict";
const { afterEach, beforeEach, describe, it } = require("node:test");
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { on } = require("node:events");
const helper = require("node-red-node-test-helper");
const redisNode = require("../redis.js");
const functionNode = require("@node-red/nodes/core/function/10-function.js");
const memoryStore = require("@node-red/runtime/lib/nodes/context/memory");
const fileStore = require("@node-red/runtime/lib/nodes/context/localfilesystem");
const { redisConfigNode } = require("./helpers/deployment");

helper.init(require.resolve("node-red"));

const TIMEOUT = 8000;
// On an auth deployment the real password is the credential to look for; without auth,
// ioredis ignores an extra password, so a sentinel value works.
const SENTINEL = process.env.REDIS_PASSWORD || "r12-sentinel-password";
const CFG = redisConfigNode("cfg", "Inst", { password: SENTINEL });

let dir;
// helper.unload() starts a localfilesystem clean() that it does not await. Removing a test's
// directory in afterEach races with that scan, so remove all of them once at process exit.
const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "t2inst-ctx-"));
process.on("exit", () => fs.rmSync(baseDir, { recursive: true, force: true }));
let statuses;
let onStatus;
let statusListener;

// Context stores are only opened by `context.load()`, which the helper never calls;
// a testNode function runs after the runtime init and before the flows start.
const loadContextStores = async () => {
  await helper._context.load();
};

function file(extra) {
  return { module: "localfilesystem", config: { dir, ...extra } };
}

async function deploy(contextStorage, instances, extraNodes = []) {
  helper.settings({ contextStorage });
  await helper.startServer();
  statuses = [];
  onStatus = new (require("node:events").EventEmitter)();
  statusListener = (e) => {
    statuses.push(e);
    onStatus.emit("status", e);
  };
  helper._events.on("node-status", statusListener);
  const flow = [CFG, { id: "t", type: "tab" }];
  instances.forEach((i) =>
    flow.push({
      type: "redis-instance",
      z: "t",
      server: "cfg",
      location: "flow",
      topic: "redis",
      wires: [],
      ...i,
    })
  );
  await helper.load([redisNode, functionNode, loadContextStores], flow.concat(extraNodes));
}

function matches(id, predicate) {
  return statuses.some((e) => e.id === id && e.status && predicate(e.status));
}

async function waitStatus(id, predicate) {
  const signal = AbortSignal.timeout(TIMEOUT);
  if (matches(id, predicate)) {
    return;
  }
  for await (const [e] of on(onStatus, "status", { signal })) {
    if (e.id === id && e.status && predicate(e.status)) {
      return;
    }
  }
}

const green = (s) => s.fill === "green";
const red = (s) => s.fill === "red";

function read(store, id = "n1") {
  return helper.getNode(id).context().flow.get("redis", store);
}

const isClient = (v) => !!v && typeof v === "object" && typeof v.ping === "function";

function errorLogged(id) {
  const log = helper.log();
  return log.getCalls().some((c) => c.args[0].level === log.ERROR && c.args[0].id === id);
}

function diskFiles() {
  return fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(".json"));
}

describe("redis-instance context store", () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(baseDir, "t-"));
  });
  afterEach(async () => {
    if (statusListener) {
      helper._events.removeListener("node-status", statusListener);
      statusListener = null;
    }
    await helper.unload();
    await helper._context.close();
    await helper.stopServer();
    helper.settings({});
  });

  // Each row: context settings, topic, stores that must hold the client, stores that must not,
  // or `refuse` when the node must not store the client at all.
  const cases = [
    ["built-in default", undefined, "redis", { has: ["_"] }],
    ["only a `_` entry naming localfilesystem", () => ({ _: file() }), "redis", { has: ["_"] }],
    [
      "default: `_` keeps built-in memory",
      () => ({ _: file(), default: "_", d: file() }),
      "redis",
      {
        has: ["_"],
        not: ["d"],
      },
    ],
    [
      "default names a memory store",
      () => ({ d: file(), ram: { module: "memory" }, default: "ram" }),
      "redis",
      {
        has: ["ram"],
        not: ["d"],
      },
    ],
    [
      "default object memory with a file store first",
      () => ({ d: file(), default: { module: "memory" } }),
      "redis",
      {
        has: ["default"],
        not: ["d"],
      },
    ],
    [
      "custom module wrapping memory is used as resolved",
      () => ({ custom: { module: (c) => memoryStore(c) } }),
      "redis",
      {
        has: ["custom"],
      },
    ],
    [
      "memory module object is built-in memory",
      () => ({ d: file(), m: { module: memoryStore }, default: "m" }),
      "redis",
      {
        has: ["m"],
      },
    ],
    [
      "disk default, fallback to ./memory",
      () => ({ d: file(), m: { module: "./memory" } }),
      "redis",
      {
        has: ["m"],
        not: ["d"],
      },
    ],
    [
      "disk default, fallback to memory.js",
      () => ({ d: file(), m: { module: "memory.js" } }),
      "redis",
      {
        has: ["m"],
        not: ["d"],
      },
    ],
    [
      "disk default, fallback to ./memory.js",
      () => ({ d: file(), m: { module: "./memory.js" } }),
      "redis",
      {
        has: ["m"],
        not: ["d"],
      },
    ],
    [
      "disk default, fallback skips a custom persistent store",
      () => ({
        d: file(),
        custom: { module: (c) => fileStore(c) },
        m: { module: "memory" },
      }),
      "redis",
      { has: ["m"], not: ["d", "custom"] },
    ],
    [
      "disk default object module",
      () => ({ default: { module: fileStore, config: { dir } }, m: { module: "memory" } }),
      "redis",
      {
        has: ["m"],
        not: ["default"],
      },
    ],
    ["disk default, no memory store", () => ({ d: file() }), "redis", { refuse: true }],
    ["file-backed store named memory", () => ({ memory: file() }), "redis", { refuse: true }],
    // topic qualifiers under a memory default
    ["qualifier memory, built-in default", undefined, "#:(memory)::redis", { has: ["_"] }],
    ["qualifier _, built-in default", undefined, "#:(_)::redis", { has: ["_"] }],
    ["qualifier unknown, built-in default", undefined, "#:(nope)::redis", { has: ["_"] }],
    [
      "qualifier memory, memory default",
      () => ({ ram: { module: "memory" }, d: file() }),
      "#:(memory)::redis",
      {
        has: ["ram"],
        not: ["d"],
      },
    ],
    [
      "qualifier _, memory default",
      () => ({ ram: { module: "memory" }, d: file() }),
      "#:(_)::redis",
      {
        has: ["ram"],
        not: ["d"],
      },
    ],
    [
      "qualifier unknown, memory default",
      () => ({ ram: { module: "memory" }, d: file() }),
      "#:(nope)::redis",
      {
        has: ["ram"],
        not: ["d"],
      },
    ],
    [
      "qualifier disk, memory default",
      () => ({ ram: { module: "memory" }, d: file() }),
      "#:(d)::redis",
      { refuse: true },
    ],
    // topic qualifiers under a disk default
    [
      "qualifier memory store, disk default",
      () => ({ d: file(), ram: { module: "memory" } }),
      "#:(ram)::redis",
      {
        has: ["ram"],
        not: ["d"],
      },
    ],
    [
      "qualifier _, disk default",
      () => ({ d: file(), ram: { module: "memory" } }),
      "#:(_)::redis",
      { refuse: true },
    ],
    [
      "qualifier unknown, disk default",
      () => ({ d: file(), ram: { module: "memory" } }),
      "#:(nope)::redis",
      { refuse: true },
    ],
    [
      "qualifier memory (not configured), disk default",
      () => ({ d: file(), ram: { module: "memory" } }),
      "#:(memory)::redis",
      { refuse: true },
    ],
    [
      "qualifier disk, disk default",
      () => ({ d: file(), ram: { module: "memory" } }),
      "#:(d)::redis",
      { refuse: true },
    ],
  ];

  for (const [name, settings, topic, expect] of cases) {
    it(name, { timeout: TIMEOUT }, async () => {
      await deploy(settings && settings(), [{ id: "n1", topic }]);
      if (expect.refuse) {
        await waitStatus("n1", red);
        assert.ok(errorLogged("n1"), "node.error was raised");
        assert.ok(!matches("n1", green), "no ready status");
        const stores = Object.keys((settings && settings()) || {}).concat("_");
        for (const s of stores) {
          assert.ok(!isClient(read(s)), "client not stored in " + s);
        }
        assert.deepStrictEqual(diskFiles(), []);
        return;
      }
      await waitStatus("n1", green);
      for (const s of expect.has) {
        assert.ok(isClient(read(s)), "client stored in " + s);
      }
      for (const s of expect.not || []) {
        assert.ok(!isClient(read(s)), "client not stored in " + s);
      }
    });
  }

  it("clears the key on close", { timeout: TIMEOUT }, async () => {
    await deploy(undefined, [{ id: "n1" }]);
    await waitStatus("n1", green);
    assert.ok(isClient(read()));
    await helper.getNode("n1").close();
    assert.strictEqual(read(), null);
  });

  it("clears the fallback store on close", { timeout: TIMEOUT }, async () => {
    await deploy({ d: file(), m: { module: "memory" } }, [{ id: "n1" }]);
    await waitStatus("n1", green);
    assert.ok(isClient(read("m")));
    await helper.getNode("n1").close();
    assert.strictEqual(read("m"), null);
  });

  it("does not clear a key that another instance owns", { timeout: TIMEOUT }, async () => {
    await deploy(undefined, [{ id: "n1" }, { id: "n2" }]);
    await waitStatus("n1", green);
    await waitStatus("n2", green);
    const second = read(undefined, "n2");
    await helper.getNode("n1").close();
    assert.strictEqual(read(undefined, "n2"), second, "n2 client survives n1 close");
    assert.ok(isClient(second));
  });

  it("keeps the credential out of context files", { timeout: TIMEOUT }, async () => {
    await deploy({ d: file(), m: { module: "memory" } }, [
      { id: "n1" },
      { id: "n2", topic: "#:(d)::other" },
    ]);
    await waitStatus("n1", green);
    await waitStatus("n2", red);
    await helper._context.close(); // flushes every store
    for (const f of diskFiles()) {
      assert.ok(!fs.readFileSync(path.join(dir, f), "utf8").includes(SENTINEL), f);
    }
  });

  it("a Function node reads the client from the fallback store", { timeout: TIMEOUT }, async () => {
    await deploy(
      { d: file(), m: { module: "memory" } },
      [{ id: "n1" }],
      [
        {
          id: "f",
          type: "function",
          z: "t",
          func: 'msg.payload = await flow.get("redis", "m").ping(); return msg;',
          outputs: 1,
          wires: [["h"]],
        },
        { id: "h", type: "helper", z: "t" },
      ]
    );
    await waitStatus("n1", green);
    const inputs = on(helper.getNode("h"), "input", { signal: AbortSignal.timeout(TIMEOUT) });
    helper.getNode("f").receive({ payload: "go" });
    for await (const [msg] of inputs) {
      assert.strictEqual(msg.payload, "PONG");
      break;
    }
  });

  it("a Function node reads the client from the default store", { timeout: TIMEOUT }, async () => {
    await deploy(
      undefined,
      [{ id: "n1" }],
      [
        {
          id: "f",
          type: "function",
          z: "t",
          func: 'msg.payload = await flow.get("redis").ping(); return msg;',
          outputs: 1,
          wires: [["h"]],
        },
        { id: "h", type: "helper", z: "t" },
      ]
    );
    await waitStatus("n1", green);
    const inputs = on(helper.getNode("h"), "input", { signal: AbortSignal.timeout(TIMEOUT) });
    helper.getNode("f").receive({ payload: "go" });
    for await (const [msg] of inputs) {
      assert.strictEqual(msg.payload, "PONG");
      break;
    }
  });
});
