#!/usr/bin/env node
"use strict";

// Release profile check (PLAN 9.6). LOCAL ONLY: never run it in CI. Run `npm run profile`
// against a Redis you started (REDIS_HOST, REDIS_PORT; default 127.0.0.1:6379).
// It runs real Node-RED children through test/helpers/node-red.js and prints a short report.
// Rules A1/A2: async/await only; every wait is an event with a deadline.
// The child runs with --expose-gc. A Function node ("probe") reads process.memoryUsage()
// after an optional forced GC, writes heap snapshots, starts and stops a CPU profile of the
// workload window (inspector Session), and reports the listener counts of the redis-instance
// client. Redis keys use a per-run prefix and are deleted at the end.
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { directRedis, redisConfigNode } = require("../test/helpers/deployment");
const { complete, debug, flow, inject } = require("../test/helpers/flows");
const { startNodeRed } = require("../test/helpers/node-red");

function positiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
}

const BATCH = 1_000; // messages per batch; memory is sampled between batches
const BATCHES = Math.ceil(positiveInt("PROFILE_MESSAGES", 10_000) / BATCH); // measured batches
const REDEPLOYS = positiveInt("PROFILE_REDEPLOYS", 200); // check 2
const WARMUP_DEPLOYS = 10; // deploys before the heap reference of check 2
const SAMPLE_EVERY = 50; // heap sample interval (deploys) in check 2
const PACKAGE_CPU_LIMIT = 10; // % of non-idle workload CPU samples in this package
const MAX_LEAK_MB = 5; // heap growth after GC over the redeploys
const MAX_LOAD_GROWTH_MB = 10; // heap growth, and external growth, after GC once the load ends
const LARGE_REPLY_VS_DIRECT = 1.5; // large reply: node sampled peak growth / direct ioredis growth
const DIRECT_RUNS = 3; // direct large-reply runs; the largest growth counts
const TOP = 8; // constructors to print after a heap snapshot comparison
const DEADLINE_MS = 120_000;

const MB = 1024 * 1024;
const mb = (bytes) => (bytes / MB).toFixed(1);
const RUN = `profile:${process.pid}:${Date.now()}:`;
const KEY = `${RUN}key`;
const LIST = `${RUN}list`;
const CHANNEL = `${RUN}channel`;
const STREAM = `${RUN}stream`;
const BIG_KEY = `${RUN}big`;
const LONG_KEY = `${RUN}long`;
const KEYS = [KEY, LIST, STREAM, `${STREAM}:L`, `${STREAM}:Ld`, BIG_KEY, LONG_KEY];
const ROOT = path.resolve(__dirname, "..");
const flags = [];
const clients = [];
const active = new Set(); // running Node-RED children
let interrupted = 0; // exit code after SIGINT (130) or SIGTERM (143)
const flag = (text) => {
  flags.push(text);
  console.log(`  FLAG: ${text}`);
};
const connect = () => {
  const c = directRedis({ commandTimeout: DEADLINE_MS });
  clients.push(c);
  return c;
};

// ---- flows ---------------------------------------------------------------------------------

function probeNodes(dir) {
  const file = (name) => path.join(dir, name);
  return [
    inject("p-gc", undefined, ["probe"], "gc"),
    inject("p-raw", undefined, ["probe"], "raw"),
    inject("p-lis", undefined, ["probe"], "listeners"),
    inject("p-cpu-start", undefined, ["probe"], "cpu-start"),
    inject("p-cpu-stop", file("cpu.cpuprofile"), ["probe"], "cpu-stop"),
    inject("p-snap1", file("before.heapsnapshot"), ["probe"], "snap"),
    inject("p-snap2", file("after.heapsnapshot"), ["probe"], "snap"),
    {
      id: "probe",
      type: "function",
      outputs: 1,
      libs: [
        { var: "proc", module: "node:process" },
        { var: "v8", module: "node:v8" },
        { var: "vm", module: "node:vm" },
        { var: "insp", module: "node:inspector/promises" },
        { var: "fsp", module: "node:fs/promises" },
      ],
      func: `if (msg.topic === "snap") return { payload: { file: v8.writeHeapSnapshot(msg.payload) } };
if (msg.topic === "listeners") {
  const c = global.get("prof");
  const names = ["ready", "error", "close", "reconnecting", "end"];
  return { payload: Object.fromEntries(names.map((n) => [n, c.listenerCount(n)])) };
}
if (msg.topic === "cpu-start") {
  const s = new insp.Session();
  s.connect();
  await s.post("Profiler.enable");
  await s.post("Profiler.setSamplingInterval", { interval: 100 });
  await s.post("Profiler.start");
  context.set("cpu", s);
  return { payload: {} };
}
if (msg.topic === "cpu-stop") {
  const s = context.get("cpu");
  const { profile } = await s.post("Profiler.stop");
  s.disconnect();
  await fsp.writeFile(msg.payload, JSON.stringify(profile));
  return { payload: {} };
}
if (msg.topic === "gc") vm.runInThisContext("gc")();
const sockets = proc.getActiveResourcesInfo().filter((r) => r === "TCPSocketWrap").length;
return { payload: { ...proc.memoryUsage(), sockets } };`,
      wires: [["p-dbg"]],
    },
    debug("p-dbg"),
  ];
}

// inject -> gen (count messages) -> node under test -> join (count) -> end -> debug.
// A redis-out node has no output, so a Complete node feeds the join. A redis-in node is driven
// by the script (def.drive), not by gen. A large-reply case ends in a sink instead of the join:
// the sink checks the reply size and samples memory while the reply is live.
function loadFlow(def, count, dir) {
  const out = def.node?.type === "redis-out";
  const next = def.large ? "sink" : "join";
  const target = def.node
    ? [{ id: "target", server: "config1", ...def.node, wires: out ? [] : [[next]] }]
    : [];
  const tail = def.large
    ? {
        id: "sink",
        type: "function",
        outputs: 1,
        libs: [{ var: "proc", module: "node:process" }],
        func: `const p = msg.payload;
const E = ${def.elen ?? 0};
let size = p.length;
let bad = false;
if (msg.stream !== undefined) {
  size = p[1].length;
  bad = size !== E;
} else if (Array.isArray(p)) {
  bad = p.some((x) => typeof x !== "string" || x.length !== E);
}
const m = proc.memoryUsage();
const s = context.get("s") || { n: 0, size: 0, bad: 0, he: 0, rss: 0 };
s.n += 1;
s.size += size;
s.bad += bad ? 1 : 0;
s.he = Math.max(s.he, m.heapUsed + m.external);
s.rss = Math.max(s.rss, m.rss);
if (s.n < ${count}) {
  context.set("s", s);
  return null;
}
context.set("s", undefined);
return { payload: s };`,
        wires: [["end-dbg"]],
      }
    : [
        {
          id: "join",
          type: "join",
          mode: "custom",
          build: "array",
          property: "payload",
          propertyType: "msg",
          key: "topic",
          joiner: "\\n",
          joinerType: "str",
          accumulate: false,
          timeout: "",
          count: String(count),
          wires: [["end"]],
        },
        {
          id: "end",
          type: "function",
          outputs: 1,
          func: `const t0 = flow.get("t0");
flow.set("t0", undefined);
return { payload: { t0: t0 ?? null, t1: Date.now(), n: msg.payload.length } };`,
          wires: [["end-dbg"]],
        },
      ];
  return flow(
    redisConfigNode("config1", "Local"),
    inject("go", undefined, def.drive ? [] : ["gen"]),
    {
      id: "gen",
      type: "function",
      outputs: 1,
      func: `flow.set("t0", Date.now());
const payload = ${JSON.stringify(def.payload)};
for (let i = 0; i < ${count}; i++) node.send({ payload });
return null;`,
      wires: [[def.node ? "target" : next]],
    },
    target,
    // A Complete node sets msg.complete, which makes Join send at once: delete it.
    out
      ? [
          complete("done", ["target"], ["strip"]),
          {
            id: "strip",
            type: "change",
            rules: [{ t: "delete", p: "complete", pt: "msg" }],
            wires: [[next]],
          },
        ]
      : [],
    tail,
    debug("end-dbg"),
    probeNodes(dir)
  );
}

// One node of every type. blpop uses a dedicated connection; the others share one.
const READY = [["in1", "subscribed"], ["in2"], ["out1"], ["cmd1"], ["lua1"], ["inst1"]];
function everyNodeFlow(dir) {
  const n = (type, fields) => ({ id: fields.id, type, server: "config1", wires: [[]], ...fields });
  return flow(
    redisConfigNode("config1", "Local"),
    n("redis-in", { id: "in1", command: "subscribe", topic: CHANNEL, obj: false }),
    n("redis-in", { id: "in2", command: "blpop", topic: LIST, obj: false, timeout: "0" }),
    n("redis-out", { id: "out1", command: "rpush", topic: LIST, obj: false }),
    n("redis-command", { id: "cmd1", command: "get", topic: KEY, params: "[]", block: false }),
    n("redis-lua-script", { id: "lua1", func: "return 1", keyval: 0, stored: false, block: false }),
    n("redis-instance", { id: "inst1", topic: "prof", location: "global" }),
    probeNodes(dir)
  );
}

// ---- measurement helpers -------------------------------------------------------------------

async function probe(nr, id = "p-gc") {
  const after = nr.mark();
  await nr.inject(id);
  const rec = await nr.waitFor("debug", (_, r) => r.id === "p-dbg", { after });
  return rec.data.msg.payload;
}

// Waits for a green status of each [nodeId, text?] after the last deploy.
async function ready(nr, nodes) {
  for (const [id, text] of nodes) {
    await nr.waitFor(
      "status",
      (d, r) => r.id === id && d.fill === "green" && (!text || d.text === text)
    );
  }
}

async function withNodeRed(args, fn) {
  if (interrupted) throw new Error("profile run interrupted");
  const nr = await startNodeRed({ nodeArgs: ["--expose-gc", ...args], timeoutMs: DEADLINE_MS });
  active.add(nr);
  try {
    // A signal during startup found no child to stop: stop this one before any workload runs.
    if (interrupted) throw new Error("profile run interrupted");
    return await fn(nr);
  } finally {
    active.delete(nr);
    await nr.stop();
  }
}

// Runs fn(dir, keep) with a temp directory. The directory is removed unless fn sets keep.value.
async function withDir(fn) {
  const dir = await scratch();
  const keep = { value: false };
  try {
    return await fn(dir, keep);
  } finally {
    if (!keep.value) await discard(dir);
  }
}

// An artifact directory. Routine ones are removed; `keep` ones are printed and stay.
const scratch = () => fs.mkdtemp(path.join(os.tmpdir(), "prof-"));
const discard = (dir) => fs.rm(dir, { recursive: true, force: true });

async function clientCount(c) {
  return (await c.client("LIST")).trim().split("\n").length;
}

// Samples of one batch profile: busy (not idle) and own (code of this package).
async function packageCpu(dir) {
  const prof = JSON.parse(await fs.readFile(path.join(dir, "cpu.cpuprofile"), "utf8"));
  const redisUrl = pathToFileURL(path.join(ROOT, "redis.js")).href;
  const libUrl = `${pathToFileURL(path.join(ROOT, "lib")).href}/`;
  const own = new Set();
  const idle = new Set();
  for (const { id, callFrame } of prof.nodes) {
    if (callFrame.functionName === "(idle)") idle.add(id);
    else if (callFrame.url === redisUrl || callFrame.url.startsWith(libUrl)) {
      own.add(id);
    }
  }
  const busy = prof.samples.filter((id) => !idle.has(id));
  if (busy.length === 0) throw new Error("the CPU profile of a measured batch has no samples");
  return { busy: busy.length, own: busy.filter((id) => own.has(id)).length };
}

// Largest growth by self size between two heap snapshots, grouped by constructor name.
async function topGrowth(fileA, fileB) {
  const load = async (file) => {
    const snap = JSON.parse(await fs.readFile(file, "utf8"));
    const fields = snap.snapshot.meta.node_fields;
    const types = snap.snapshot.meta.node_types[0];
    const [ti, ni, si] = ["type", "name", "self_size"].map((f) => fields.indexOf(f));
    const groups = new Map();
    for (let i = 0; i < snap.nodes.length; i += fields.length) {
      const type = types[snap.nodes[i + ti]];
      const key =
        type === "object" || type === "closure"
          ? `${type}:${snap.strings[snap.nodes[i + ni]]}`
          : type;
      const g = groups.get(key) ?? [0, 0];
      g[0] += 1;
      g[1] += snap.nodes[i + si];
      groups.set(key, g);
    }
    return groups;
  };
  const [a, b] = [await load(fileA), await load(fileB)];
  return [...b]
    .map(([key, [count, size]]) => [
      key,
      count - (a.get(key)?.[0] ?? 0),
      size - (a.get(key)?.[1] ?? 0),
    ])
    .sort((x, y) => y[2] - x[2])
    .slice(0, TOP);
}

// Prints the kept profile files of a heap-prof re-run and the constructors that grew.
async function printRerun(dir) {
  for (const f of await fs.readdir(dir)) console.log(`  kept: ${path.join(dir, f)}`);
  const snaps = ["before", "after"].map((n) => path.join(dir, `${n}.heapsnapshot`));
  for (const [key, count, size] of await topGrowth(...snaps)) {
    console.log(
      `    ${key}: ${count >= 0 ? "+" : ""}${count} objects, ${(size / 1024).toFixed(0)} KiB`
    );
  }
}

// ---- check 1 and 3: package CPU share and memory under load, large replies ------------------

const execOk = async (p) => {
  for (const [err] of await p.exec()) if (err) throw err;
};
// multi: one MULTI/EXEC, so a blocked reader gets the whole batch in one reply
const rpcPipe = (c, count, build, multi = false) => {
  const p = multi ? c.multi() : c.pipeline();
  for (let i = 0; i < count; i++) build(p);
  return p;
};

const XREAD_NODE = {
  type: "redis-in",
  command: "xreadgroup",
  topic: `${STREAM}:>`,
  groupname: "g",
  consumername: "c",
  obj: false,
};

const CASES = [
  {
    name: "scaffold (no Redis)",
    payload: "v",
  },
  {
    name: "redis-command SET",
    node: { type: "redis-command", command: "set", topic: KEY, params: "[]", block: false },
    payload: "v",
  },
  {
    name: "redis-command GET",
    node: { type: "redis-command", command: "get", topic: KEY, params: "[]", block: false },
    setup: (c) => c.set(KEY, "v"),
  },
  {
    name: "redis-out RPUSH",
    node: { type: "redis-out", command: "rpush", topic: LIST, obj: false },
    payload: "v",
  },
  {
    name: "redis-in subscribe",
    node: { type: "redis-in", command: "subscribe", topic: CHANNEL, obj: false },
    drive: (c) => execOk(rpcPipe(c, BATCH, (p) => p.publish(CHANNEL, "v"))),
  },
  {
    name: "redis-in xreadgroup",
    node: XREAD_NODE,
    drive: (c) => execOk(rpcPipe(c, BATCH, (p) => p.xadd(STREAM, "*", "f", "v"))),
  },
];

const BIG = "x".repeat(10 * MB);
// `expect`: the reply size the sink must see (characters, elements or value characters).
const LARGE = [
  {
    name: "GET 10 MB string",
    large: true,
    node: { type: "redis-command", command: "get", topic: BIG_KEY, params: "[]", block: false },
    count: 1,
    bytes: BIG.length,
    expect: BIG.length,
    setup: (c) => c.set(BIG_KEY, BIG),
    read: (c) => c.get(BIG_KEY),
  },
  {
    name: "LRANGE 100,000 elements",
    large: true,
    node: { type: "redis-command", command: "lrange", topic: LONG_KEY, params: "[]", block: false },
    payload: [0, -1],
    count: 1,
    bytes: 100_000 * 10,
    expect: 100_000,
    elen: 10,
    setup: async (c) => {
      const items = Array.from({ length: 100_000 }, (_, i) => String(i).padStart(10, "0"));
      await c.rpush(LONG_KEY, ...items);
    },
    read: (c) => c.lrange(LONG_KEY, 0, -1),
  },
  {
    name: "xreadgroup 100 x 100 KB",
    large: true,
    node: { ...XREAD_NODE, topic: `${STREAM}:L:>` },
    drive: (c) =>
      execOk(rpcPipe(c, 100, (p) => p.xadd(`${STREAM}:L`, "*", "f", "y".repeat(100_000)), true)),
    count: 100,
    bytes: 100 * 100_000,
    expect: 100 * 100_000,
    elen: 100_000,
    setup: (c) => c.xgroup("CREATE", `${STREAM}:L`, "g", "$", "MKSTREAM"),
    // direct: the same entries on their own stream, read with the node's COUNT 100
    prep: async (c) => {
      await c.xgroup("CREATE", `${STREAM}:Ld`, "g", "$", "MKSTREAM");
      await execOk(
        rpcPipe(c, 100, (p) => p.xadd(`${STREAM}:Ld`, "*", "f", "y".repeat(100_000)), true)
      );
    },
    read: (c) =>
      c.xreadgroup(
        ...["GROUP", "g", "c", "COUNT", 100, "BLOCK", 1000, "STREAMS", `${STREAM}:Ld`, ">"]
      ),
  },
];

// Deploys the case, runs `batches` batches, samples memory between them. `opts.dir` holds the
// probe output. `opts.cpu` profiles each measured batch alone (not the warm-up). `opts.snap` writes heap snapshots.
async function measure(nr, c, def, batches, opts) {
  const count = def.count ?? BATCH;
  await c.del(...KEYS);
  await def.setup?.(c);
  if (def.node?.command === "xreadgroup" && !def.large) {
    await c.xgroup("CREATE", STREAM, "g", "$", "MKSTREAM");
  }
  await nr.deploy(loadFlow(def, count, opts.dir));
  if (def.node) {
    await ready(nr, [["target", def.node.command === "subscribe" ? "subscribed" : undefined]]);
  }
  const before = await probe(nr);
  if (opts.snap) await probe(nr, "p-snap1");
  const peak = { ...before };
  const ms = [];
  let end;
  const cpu = { busy: 0, own: 0 };
  for (let i = 0; i < batches; i++) {
    const profiled = opts.cpu && i > 0; // each measured batch has its own profile
    if (profiled) await probe(nr, "p-cpu-start");
    const after = nr.mark();
    const start = Date.now();
    if (def.drive) await def.drive(c);
    else await nr.inject("go");
    const rec = await nr.waitFor("debug", (_, r) => r.id === "end-dbg", { after, ms: DEADLINE_MS });
    if (profiled) {
      await probe(nr, "p-cpu-stop");
      const b = await packageCpu(opts.dir);
      cpu.busy += b.busy;
      cpu.own += b.own;
    }
    end = rec.data.msg.payload;
    if (end.n !== count) throw new Error(`${def.name}: ${end.n} messages, expected ${count}`);
    if (def.large && end.bad) {
      throw new Error(`${def.name}: ${end.bad} replies had a wrong element length`);
    }
    if (def.large && end.size !== def.expect) {
      throw new Error(`${def.name}: reply size ${end.size}, expected ${def.expect}`);
    }
    ms.push(end.t1 - (end.t0 ?? start));
    const sample = await probe(nr, "p-raw");
    for (const k of ["heapUsed", "external", "rss"]) {
      peak[k] = Math.max(peak[k], sample[k]);
    }
  }
  const final = await probe(nr);
  if (opts.snap) await probe(nr, "p-snap2");
  return { ms, before, peak, final, end, cpu: (100 * cpu.own) / cpu.busy };
}

const rate = (ms) => ((ms.length - 1) * BATCH * 1000) / ms.slice(1).reduce((a, b) => a + b, 0);
const heapGrowth = (m) => m.final.heapUsed - m.before.heapUsed;
const extGrowth = (m) => m.final.external - m.before.external;
const memLine = (m) =>
  `heap ${mb(m.before.heapUsed)}->peak ${mb(m.peak.heapUsed)}->gc ${mb(m.final.heapUsed)} MB ` +
  `(${mb(heapGrowth(m))}), external ${mb(m.before.external)}->peak ${mb(m.peak.external)}->gc ` +
  `${mb(m.final.external)} MB (${mb(extGrowth(m))}), rss peak ${mb(m.peak.rss)} MB`;

// Runs one case in a fresh child and returns its measure() result.
async function runCase(c, def, batches, args, opts) {
  return withNodeRed(args, async (nr) => {
    await nr.deploy(flow(probeNodes(opts.dir)));
    return measure(nr, c, def, batches, opts);
  });
}

// Largest heap + external growth of the same command through ioredis alone, in the parent.
async function directGrowth(c, def) {
  let best = 0;
  for (let i = 0; i < DIRECT_RUNS; i++) {
    await c.del(...KEYS);
    await def.setup?.(c);
    await def.prep?.(c);
    global.gc();
    const b = process.memoryUsage();
    const reply = await def.read(c);
    const a = process.memoryUsage();
    if (reply == null) throw new Error(`${def.name}: the direct read returned nothing`);
    best = Math.max(best, a.heapUsed + a.external - b.heapUsed - b.external);
  }
  return best;
}

async function loadChecks(c) {
  const batches = BATCHES + 1; // the first batch is a warm-up
  console.log(`\nCheck 1 and 3: ${BATCHES * BATCH} messages per case, batches of ${BATCH}`);
  const rerun = [];
  let scaffold;
  for (const def of CASES) {
    await withDir(async (dir, keep) => {
      const m = await runCase(c, def, batches, [], { dir, cpu: true });
      const nrRate = rate(m.ms);
      console.log(`\n${def.name}: node ${nrRate.toFixed(0)} msg/s`);
      if (!def.node) {
        scaffold = nrRate;
      } else {
        const cpu = m.cpu;
        console.log(
          `  scaffold ${scaffold.toFixed(0)} msg/s, ${(1e6 / nrRate - 1e6 / scaffold).toFixed(1)} us per message above the scaffold (includes Node-RED and ioredis time), ` +
            `package CPU share ${cpu.toFixed(1)} %`
        );
        if (cpu > PACKAGE_CPU_LIMIT) {
          flag(
            `${def.name}: package CPU share ${cpu.toFixed(1)} % is above ${PACKAGE_CPU_LIMIT} %`
          );
          console.log(`  kept: ${path.join(dir, "cpu.cpuprofile")}`);
          keep.value = true;
        }
      }
      console.log(`  ${memLine(m)}`);
      if (heapGrowth(m) > MAX_LOAD_GROWTH_MB * MB) {
        flag(`${def.name}: heap grew ${mb(heapGrowth(m))} MB after GC`);
        rerun.push(def);
      }
      if (extGrowth(m) > MAX_LOAD_GROWTH_MB * MB) {
        flag(`${def.name}: external memory grew ${mb(extGrowth(m))} MB after GC`);
        rerun.push(def);
      }
    });
  }
  console.log("\nLarge replies (sampled peak: memory read in the child while the reply is live)");
  for (const def of LARGE) {
    await withDir(async (dir) => {
      const m = await runCase(c, def, 1, [], { dir });
      const peakGrowth = m.end.he - m.before.heapUsed - m.before.external;
      const direct = await directGrowth(c, def);
      const ratio = peakGrowth / direct;
      console.log(
        `  ${def.name}: node sampled peak growth ${mb(peakGrowth)} MB (${mb(peakGrowth / def.count)} MB per message), ` +
          `direct ioredis ${mb(direct)} MB, ${ratio.toFixed(2)}x direct, ` +
          `${(peakGrowth / def.bytes).toFixed(1)}x payload (information only), rss ${mb(m.end.rss)} MB, size ${m.end.size} ok`
      );
      if (ratio > LARGE_REPLY_VS_DIRECT) {
        flag(
          `${def.name}: sampled peak is ${ratio.toFixed(2)}x direct ioredis (limit ${LARGE_REPLY_VS_DIRECT})`
        );
        rerun.push(def);
      }
    });
  }
  for (const def of new Set(rerun)) {
    const dir = await scratch();
    console.log(`\nRe-run of ${def.name} with --heap-prof; artifacts in ${dir}`);
    await runCase(c, def, def.large ? 1 : batches, ["--heap-prof", `--heap-prof-dir=${dir}`], {
      dir,
      snap: true,
    });
    await printRerun(dir);
  }
}

// ---- check 2: leaks over redeploys ----------------------------------------------------------

async function leakCheck(c, args, dir, snap) {
  const full = everyNodeFlow(dir);
  const empty = flow(probeNodes(dir));
  return withNodeRed(args, async (nr) => {
    const deployFull = async () => {
      await nr.deploy(full);
      await ready(nr, READY);
    };
    await nr.deploy(empty);
    const start = { clients: await clientCount(c), sockets: (await probe(nr)).sockets };
    await deployFull();
    const lisFirst = await probe(nr, "p-lis");
    for (let i = 1; i < WARMUP_DEPLOYS; i++) await deployFull();
    const warm = await probe(nr);
    if (snap) await probe(nr, "p-snap1");
    const samples = [];
    for (let i = 1; i <= REDEPLOYS; i++) {
      await deployFull();
      if (i % SAMPLE_EVERY === 0) samples.push((await probe(nr)).heapUsed);
    }
    const lisLast = await probe(nr, "p-lis");
    const deployed = { clients: await clientCount(c) };
    const last = await probe(nr);
    if (snap) await probe(nr, "p-snap2");
    await nr.deploy(empty);
    const end = await probe(nr);
    return {
      start,
      deployed,
      end: { ...end, clients: await clientCount(c) },
      warm,
      last,
      samples,
      lisFirst,
      lisLast,
    };
  });
}

async function leakChecks(c) {
  console.log(`\nCheck 2: ${REDEPLOYS} redeploys of a flow with every node type`);
  const r = await withDir((dir) => leakCheck(c, [], dir, false));
  const growth = r.last.heapUsed - r.warm.heapUsed;
  console.log(
    `  heap after GC: ${mb(r.warm.heapUsed)} MB (after ${WARMUP_DEPLOYS} deploys) -> ` +
      `${r.samples.map((h) => mb(h)).join(", ")} -> ${mb(r.last.heapUsed)} MB (growth ${mb(growth)} MB)`
  );
  console.log(
    `  CLIENT LIST: start ${r.start.clients}, flow deployed ${r.deployed.clients}, after empty deploy ${r.end.clients}`
  );
  console.log(
    `  child sockets: start ${r.start.sockets}, flow deployed ${r.last.sockets}, after empty deploy ${r.end.sockets}`
  );
  console.log(
    `  client listeners after the first and the last redeploy: ${JSON.stringify(r.lisFirst)} -> ${JSON.stringify(r.lisLast)}`
  );
  if (r.deployed.clients <= r.start.clients) flag("the flow opened no Redis connection");
  if (r.last.sockets <= r.start.sockets) flag("the child opened no socket for the flow");
  if (r.end.clients !== r.start.clients) flag(`CLIENT LIST ${r.start.clients} -> ${r.end.clients}`);
  if (r.end.sockets !== r.start.sockets)
    flag(`child sockets ${r.start.sockets} -> ${r.end.sockets}`);
  for (const k of Object.keys(r.lisFirst)) {
    if (r.lisLast[k] > r.lisFirst[k]) flag(`"${k}" listeners ${r.lisFirst[k]} -> ${r.lisLast[k]}`);
  }
  if (growth > MAX_LEAK_MB * MB) {
    flag(`heap grew ${mb(growth)} MB over ${REDEPLOYS} redeploys`);
    console.log("Re-run with --heap-prof and heap snapshots");
    const again = await scratch();
    console.log(`  artifacts in ${again}`);
    await leakCheck(c, ["--heap-prof", `--heap-prof-dir=${again}`], again, true);
    await printRerun(again);
  }
}

// Deletes the run's keys through a new client, because an interrupt closes the others.
async function cleanup() {
  const k = directRedis({ commandTimeout: DEADLINE_MS });
  try {
    await k.del(...KEYS);
  } catch (err) {
    flag(`cleanup of the ${RUN} keys failed: ${err.message}`);
  } finally {
    k.disconnect();
    for (const client of clients) client.disconnect();
  }
}

// SIGINT or SIGTERM: stop the children and close the clients. The pending waits of main then
// fail, and the finally blocks of main, withNodeRed and withDir do the rest.
async function interrupt(code) {
  interrupted = code;
  for (const nr of active) {
    try {
      await nr.stop();
    } catch (err) {
      console.error(`stopping Node-RED: ${err.message}`);
    }
  }
  for (const client of clients) client.disconnect();
}
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, () => interrupt(code));
}

async function main() {
  const started = Date.now();
  if (typeof global.gc !== "function")
    throw new Error("run with node --expose-gc (npm run profile)");
  const c = connect();
  try {
    await loadChecks(c);
    await leakChecks(c);
  } catch (err) {
    if (!interrupted) {
      console.error(err);
      process.exitCode = 1;
    }
    return;
  } finally {
    await cleanup();
    if (interrupted) process.exit(interrupted);
  }
  console.log(
    `\n${flags.length ? `${flags.length} FLAG(S)` : "No flags"}; ${((Date.now() - started) / 1000).toFixed(0)} s`
  );
  process.exitCode = flags.length ? 1 : 0;
}

main();
