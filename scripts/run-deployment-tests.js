"use strict";

// Usage: node scripts/run-deployment-tests.js [deployment ...]
// With no arguments every deployment runs (plus MemoryDB when MEMORYDB_ENABLED=1); with names,
// only those run (CI uses this for one matrix job per deployment). TEST_COVERAGE=1 adds
// runtime (redis.js and lib/) coverage to the summary.
// TEST_TIER=ci (npm run test:ci) runs only the CI deployments, each with its explicit CI spec
// list below. A listed spec that does not exist fails the run. Without a tier, every spec runs.

const path = require("node:path");
const fs = require("node:fs/promises");
const os = require("node:os");
const {
  ROOT,
  authEnv,
  authOptions,
  ensureDockerReady,
  noauthOptions,
  printSummary,
  pullImagesFor,
  runDeployment,
  runNodeTest,
  unauthEnv,
} = require("./deployment-runner");

const TOPOLOGY_SPECS = new Set([
  "memorydb_deployment_spec.js",
  "redis_cluster_deployment_spec.js",
  "redis_sentinel_deployment_spec.js",
  "redis_unix_socket_deployment_spec.js",
]);

async function standaloneSpecs() {
  const names = await fs.readdir(path.join(ROOT, "test"));
  return names
    .filter((name) => /_spec\.js$/.test(name) && !TOPOLOGY_SPECS.has(name))
    .sort()
    .map((name) => `test/${name}`);
}

// Essential specs for GitHub CI (docs/PLAN.md 9.5). The two command matrix specs,
// redis_status_slow_spec.js, valkey-auth, the Valkey cluster/Sentinel deployments, single-unix
// and MemoryDB run locally only.
const CI_SPECS = [
  "redis_connections_spec.js",
  "redis_status_spec.js",
  "redis_in_spec.js",
  "redis_out_spec.js",
  "redis_command_spec.js",
  "redis_lua_spec.js",
  "redis_closed_input_spec.js",
  "redis_instance_spec.js",
  "ioredis_v6_characterization_spec.js",
  "redis_command_datalist_spec.js",
];
// Deployment name -> CI spec list. Deployments not listed here run locally only.
const CI_TIER = {
  "single-noauth": CI_SPECS,
  "valkey-noauth": CI_SPECS,
  "single-auth": ["redis_credentials_spec.js", "redis_connections_spec.js"],
  "cluster-auth": ["redis_cluster_deployment_spec.js"],
  "sentinel-auth": ["redis_sentinel_deployment_spec.js"],
};

async function applyCiTier(all) {
  const present = new Set(await fs.readdir(path.join(ROOT, "test")));
  const missing = [...new Set(Object.values(CI_TIER).flat())].filter((n) => !present.has(n));
  if (missing.length > 0) {
    throw new Error(`CI spec file(s) not found in test/: ${missing.join(", ")}`);
  }
  return all
    .filter((d) => d.name in CI_TIER)
    .map((d) => ({ ...d, specs: CI_TIER[d.name].map((n) => `test/${n}`) }));
}

let unixSocketDir;

function missingMemoryDbEnv() {
  const required = ["MEMORYDB_ENDPOINT", "MEMORYDB_PORT", "MEMORYDB_USERNAME", "MEMORYDB_PASSWORD"];
  return required.filter((name) => !process.env[name]);
}

// MemoryDB is a remote, opt-in deployment: no Docker lifecycle, so it has its own runner.
async function runMemoryDb() {
  const result = { name: "memorydb", status: "SKIP", startMs: 0, testMs: 0 };
  if (process.env.MEMORYDB_ENABLED !== "1") {
    console.log("\n==> memorydb: skipped (MEMORYDB_ENABLED is not 1)");
    return result;
  }
  const missing = missingMemoryDbEnv();
  if (missing.length > 0) {
    result.status = "FAIL";
    result.error = `MEMORYDB_ENABLED=1 but missing: ${missing.join(", ")}`;
    return result;
  }
  console.log("\n==> memorydb: running AWS MemoryDB tests");
  const started = performance.now();
  try {
    const run = await runNodeTest(
      ["test/memorydb_deployment_spec.js"],
      { REDIS_DEPLOYMENT: "memorydb" },
      "memorydb"
    );
    Object.assign(result, run, { status: run.code === 0 ? "PASS" : "FAIL" });
  } catch (err) {
    result.status = "FAIL";
    result.error = err.message;
  }
  result.testMs = performance.now() - started;
  return result;
}

const SENTINELS = "127.0.0.1:26379,127.0.0.1:26380,127.0.0.1:26381";
const CLUSTER_NODES = "127.0.0.1:7000,127.0.0.1:7001";

async function buildDeployments() {
  const standalone = await standaloneSpecs();
  const single = (name, engine, auth) => ({
    name,
    env: auth ? authEnv(name) : unauthEnv(name),
    specs: standalone,
    version: { options: auth ? authOptions() : noauthOptions(), engine },
  });
  const cluster = (name, engine) => ({
    name,
    env: Object.assign(authEnv(name), { REDIS_CLUSTER_NODES: CLUSTER_NODES }),
    specs: ["test/redis_cluster_deployment_spec.js"],
    clusterInit: true,
    version: { options: authOptions(7000), engine },
  });
  const sentinel = (name, engine) => ({
    name,
    env: Object.assign(authEnv(name), {
      REDIS_SENTINELS: SENTINELS,
      REDIS_SENTINEL_MASTER_NAME: "mymaster",
    }),
    specs: ["test/redis_sentinel_deployment_spec.js"],
    version: { options: authOptions(), engine },
  });
  return [
    single("single-noauth", "Redis", false),
    single("single-auth", "Redis", true),
    cluster("cluster-auth", "Redis"),
    sentinel("sentinel-auth", "Redis"),
    single("valkey-noauth", "Valkey", false),
    single("valkey-auth", "Valkey", true),
    cluster("valkey-cluster-auth", "Valkey"),
    sentinel("valkey-sentinel-auth", "Valkey"),
    {
      name: "single-unix",
      env: { REDIS_DEPLOYMENT: "single-unix" },
      specs: ["test/redis_unix_socket_deployment_spec.js"],
      // The socket file needs a real shared filesystem path between the container and this
      // host process (Unix sockets, unlike TCP ports, aren't reachable through Docker's
      // network namespace) — a temporary directory bind-mounted in for this one deployment
      // and removed again afterward, never committed to the repo. Readiness is the compose
      // healthcheck (redis-cli over the socket); the host-side version probe then connects.
      before: async () => {
        unixSocketDir = await fs.mkdtemp(path.join(os.tmpdir(), "node-red-contrib-redis-unix-"));
        await fs.chmod(unixSocketDir, 0o777);
        process.env.REDIS_UNIX_SOCKET_DIR = unixSocketDir;
        process.env.REDIS_UNIX_SOCKET_PATH = path.join(unixSocketDir, "redis.sock");
      },
      version: {
        get options() {
          return { path: process.env.REDIS_UNIX_SOCKET_PATH };
        },
        engine: "Redis",
      },
      after: async () => {
        delete process.env.REDIS_UNIX_SOCKET_DIR;
        delete process.env.REDIS_UNIX_SOCKET_PATH;
        if (unixSocketDir) {
          await fs.rm(unixSocketDir, { recursive: true, force: true });
          unixSocketDir = undefined;
        }
      },
    },
  ];
}

async function main() {
  try {
    const ci = process.env.TEST_TIER === "ci";
    const built = await buildDeployments();
    const all = ci ? await applyCiTier(built) : built;
    const requested = process.argv.slice(2);
    const known = new Set([...all.map((d) => d.name), ...(ci ? [] : ["memorydb"])]);
    const unknown = requested.filter((name) => !known.has(name));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown deployment(s): ${unknown.join(", ")}. Known: ${[...known].join(", ")}`
      );
    }
    const selected = requested.length ? all.filter((d) => requested.includes(d.name)) : all;

    if (selected.length > 0) {
      await ensureDockerReady();
      await pullImagesFor(selected.map((d) => d.name));
    }

    const results = [];
    for (const deployment of selected) {
      results.push(await runDeployment(deployment));
    }
    if (!ci && (!requested.length || requested.includes("memorydb"))) {
      results.push(await runMemoryDb());
    }
    printSummary(results);
    process.exitCode = results.some((r) => r.status === "FAIL") ? 1 : 0;
  } catch (err) {
    console.error(err.stack || err.message || err);
    process.exitCode = 1;
  }
}

main();
