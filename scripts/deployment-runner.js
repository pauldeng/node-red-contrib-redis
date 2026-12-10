"use strict";

// Shared Docker-deployment mechanics for npm test and npm run test:playwright. Deployment
// definitions belong in the entry-point scripts; this module owns orchestration.
//
// Readiness is never polled here: every compose.yml declares Docker healthchecks and the
// runner consumes them through `docker compose up --wait --wait-timeout`. Cluster topologies add
// a one-shot `cluster-init` service (its exit code is the event) and an idle `cluster-ready`
// service whose healthcheck proves the cluster converged.

const path = require("node:path");
const fs = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { performance } = require("node:perf_hooks");
const Redis = require("ioredis");

const ROOT = path.resolve(__dirname, "..");
const LOG_DIR = path.join(ROOT, "test-results", "deployment-logs");
const AUTH_USERNAME = "node_red";
const AUTH_PASSWORD = "node-red-pass";
let DOCKER_COMMAND = ["docker"];

// Deadlines (seconds). The wait-timeouts are enforced by Docker; the exec deadlines are the
// outer bound in case the docker CLI itself hangs.
const UP_WAIT_SECONDS = 90;
const CLUSTER_READY_WAIT_SECONDS = 30;
const CLUSTER_INIT_SECONDS = 60;
const EXEC_GRACE_SECONDS = 60;
const PULL_SECONDS = 300;
const DOWN_SECONDS = 120;
const TEST_SECONDS = 30 * 60;

// Runs a command and resolves to { code, output }. `output` is stdout when `capture` or `tee`
// is set. A deadline aborts the child (spawn's `signal` kills it and rejects the close wait).
async function exec(command, args, options = {}) {
  const { env, seconds, capture, tee, quiet } = options;
  const piped = Boolean(capture || tee);
  const child = spawn(command, args, {
    cwd: ROOT,
    env: Object.assign({}, process.env, env || {}),
    stdio: [
      quiet ? "ignore" : "inherit",
      piped ? "pipe" : quiet ? "ignore" : "inherit",
      quiet ? "ignore" : "inherit",
    ],
    signal: seconds ? AbortSignal.timeout(seconds * 1000) : undefined,
  });
  let output = "";
  if (piped) {
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (tee) {
        process.stdout.write(chunk);
      }
    });
  }
  try {
    const [code] = await once(child, "close");
    return { code, output };
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error(`${command} ${args.join(" ")} exceeded its ${seconds}s deadline`);
    }
    throw err;
  }
}

async function run(command, args, options) {
  const result = await exec(command, args, options);
  if (result.code !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.code}`);
  }
  return result;
}

async function canRun(command, args) {
  try {
    return (await exec(command, args, { quiet: true, seconds: 60 })).code === 0;
  } catch {
    return false;
  }
}

async function resolveDockerCommand() {
  if ((await canRun("docker", ["info"])) && (await canRun("docker", ["compose", "version"]))) {
    return ["docker"];
  }
  if (
    (await canRun("sudo", ["-n", "docker", "info"])) &&
    (await canRun("sudo", ["-n", "docker", "compose", "version"]))
  ) {
    return ["sudo", "-n", "docker"];
  }
  return ["docker"];
}

async function ensureDockerReady() {
  await run("bash", [path.join("scripts", "ensure-docker-ubuntu.sh")]);
  DOCKER_COMMAND = await resolveDockerCommand();
}

function dockerExec(args, options) {
  return exec(DOCKER_COMMAND[0], DOCKER_COMMAND.slice(1).concat(args), options);
}

async function docker(args, options) {
  const result = await dockerExec(args, options);
  if (result.code !== 0) {
    throw new Error(`docker ${args.join(" ")} exited with ${result.code}`);
  }
  return result;
}

function composeFile(name) {
  return path.join("test", "deployments", name, "compose.yml");
}

// `allProfiles` also selects the profile-gated cluster services (for config/logs/down); plain
// `up` must not, so cluster-init/cluster-ready only run when named explicitly.
function compose(name, args, options = {}) {
  const base = ["compose", "-p", `node-red-contrib-redis-${name}`, "-f", composeFile(name)];
  return base.concat(options.allProfiles ? ["--profile", "*"] : [], args);
}

// The compose files are the only place images are named (pinned literal tags).
async function imagesFor(names) {
  const images = new Set();
  for (const name of names) {
    const { output } = await docker(
      ["compose", "-f", composeFile(name), "--profile", "*", "config", "--images"],
      { capture: true, seconds: 60 }
    );
    for (const image of output.split("\n").map((line) => line.trim())) {
      if (image) {
        images.add(image);
      }
    }
  }
  return [...images];
}

async function pullImagesFor(names) {
  for (const image of await imagesFor(names)) {
    console.log(`==> pulling ${image}`);
    await docker(["pull", image], { seconds: PULL_SECONDS });
  }
}

async function composeDown(name) {
  try {
    await dockerExec(compose(name, ["down", "-v", "--remove-orphans"], { allProfiles: true }), {
      quiet: true,
      seconds: DOWN_SECONDS,
    });
  } catch (err) {
    console.error(`==> ${name}: compose down failed: ${err.message}`);
  }
}

// Writes `docker compose logs` for a failed deployment to test-results/deployment-logs/.
async function saveLogs(name) {
  try {
    const { output } = await docker(
      compose(name, ["logs", "--no-color", "--timestamps"], { allProfiles: true }),
      { capture: true, seconds: 60 }
    );
    await fs.mkdir(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${name}.log`);
    await fs.writeFile(file, output);
    console.log(`==> ${name}: container logs saved to ${path.relative(ROOT, file)}`);
  } catch (err) {
    console.error(`==> ${name}: could not save container logs: ${err.message}`);
  }
}

// Brings a deployment up and waits for it through Docker healthchecks only.
async function startDeployment(name, { clusterInit = false } = {}) {
  await composeDown(name);
  await docker(compose(name, ["up", "-d", "--wait", "--wait-timeout", String(UP_WAIT_SECONDS)]), {
    seconds: UP_WAIT_SECONDS + EXEC_GRACE_SECONDS,
  });
  if (clusterInit) {
    await docker(compose(name, ["run", "--rm", "--no-deps", "-T", "cluster-init"]), {
      seconds: CLUSTER_INIT_SECONDS,
    });
    await docker(
      compose(name, [
        "up",
        "-d",
        "--wait",
        "--wait-timeout",
        String(CLUSTER_READY_WAIT_SECONDS),
        "cluster-ready",
      ]),
      { seconds: CLUSTER_READY_WAIT_SECONDS + EXEC_GRACE_SECONDS }
    );
  }
}

async function stopDeployment(name) {
  console.log(`==> ${name}: tearing down Docker deployment`);
  await composeDown(name);
}

function quietRedis(client) {
  client.on("error", () => {});
  return client;
}

function authEnv(name) {
  return {
    REDIS_DEPLOYMENT: name,
    REDIS_HOST: "127.0.0.1",
    REDIS_PORT: "6379",
    REDIS_USERNAME: AUTH_USERNAME,
    REDIS_PASSWORD: AUTH_PASSWORD,
  };
}

function unauthEnv(name) {
  return {
    REDIS_DEPLOYMENT: name,
    REDIS_HOST: "127.0.0.1",
    REDIS_PORT: "6379",
  };
}

function authOptions(port = 6379) {
  return {
    host: "127.0.0.1",
    port,
    username: AUTH_USERNAME,
    password: AUTH_PASSWORD,
    connectTimeout: 500,
    maxRetriesPerRequest: 1,
    retryStrategy: null,
  };
}

function noauthOptions(port = 6379) {
  return {
    host: "127.0.0.1",
    port,
    connectTimeout: 500,
    maxRetriesPerRequest: 1,
    retryStrategy: null,
  };
}

// Valkey's INFO server reports `redis_version` as a client-compatibility stand-in, not its
// actual version. The real version is under `valkey_version`, alongside server_name:valkey.
async function logServerVersion(options, label, expectedEngine) {
  const client = quietRedis(new Redis(options));
  try {
    const info = await client.call("INFO", "server");
    const isValkey = /(?:^|\n)server_name:valkey/.test(info);
    const engine = isValkey ? "Valkey" : "Redis";
    if (expectedEngine && engine !== expectedEngine) {
      throw new Error(`${label} expected ${expectedEngine}, received ${engine}`);
    }
    const field = isValkey ? "valkey_version" : "redis_version";
    const match = new RegExp(`${field}:(\\S+)`).exec(info);
    const version = match ? match[1] : "(unknown)";
    console.log(`==> ${label}: ${engine} ${version}`);
    return { engine, version };
  } finally {
    client.disconnect();
  }
}

// --test-concurrency=1 keeps spec files running one at a time: they share one live
// Redis/Valkey server per deployment and mutate global server state (CONFIG SET, ACL
// users, SLOWLOG), so concurrent files would race on that shared state.
// TEST_COVERAGE=1 collects V8 coverage of the runtime (redis.js and lib/) with NODE_V8_COVERAGE.
// The variable reaches every process: the test files and the Node-RED child processes that the
// real harness starts. c8 then reports the raw data of this deployment, which stays in
// test-results/coverage/<deployment>/raw for a merge over all deployments.
const COVERAGE_DIR = path.join(ROOT, "test-results", "coverage");

async function runNodeTest(specs, env, name = "run") {
  const args = ["--test", "--test-concurrency=1"];
  const coverage = process.env.TEST_COVERAGE === "1";
  const rawDir = path.join(COVERAGE_DIR, name, "raw");
  if (coverage) {
    await fs.rm(rawDir, { recursive: true, force: true });
    await fs.mkdir(rawDir, { recursive: true });
    env = Object.assign({}, env, { NODE_V8_COVERAGE: rawDir });
  }
  const { code, output } = await exec(process.execPath, args.concat(specs), {
    env,
    tee: true,
    seconds: TEST_SECONDS,
  });
  const text = output.replace(/\u001b\[[0-9;]*m/g, "");
  const count = (label) => {
    const match = new RegExp(`(?:^|\\n)(?:#|ℹ) ${label} (\\d+)`).exec(text);
    return match ? Number(match[1]) : 0;
  };
  let cov = null;
  if (coverage) {
    cov = await coverageSummary(rawDir);
  }
  return {
    code,
    pass: count("pass"),
    fail: count("fail"),
    skipped: count("skipped"),
    coverage: cov,
  };
}

// c8 text-summary of one raw coverage folder: { lines, branches, functions } in percent.
async function coverageSummary(rawDir) {
  const { code, output } = await exec(
    process.execPath,
    [
      require.resolve("c8/bin/c8.js"),
      "report",
      "--temp-directory",
      rawDir,
      "--report-dir",
      path.join(rawDir, "..", "report"),
      "--include",
      "redis.js",
      "--include",
      "lib/**",
      "--reporter",
      "text-summary",
    ],
    { capture: true, seconds: EXEC_GRACE_SECONDS }
  );
  // A report without data must fail the deployment: a killed Node-RED child writes no coverage.
  const num = (label) => {
    const match = new RegExp(`${label}\\s*:\\s*([\\d.]+)%\\s*\\(\\s*\\d+/(\\d+)`).exec(output);
    if (!match || Number(match[2]) === 0) {
      throw new Error(
        `coverage requested but the report has no data for redis.js or lib/:\n${output}`
      );
    }
    return match[1];
  };
  if (code !== 0) {
    throw new Error(`c8 report exited with code ${code}:\n${output}`);
  }
  return { lines: num("Lines"), branches: num("Branches"), functions: num("Functions") };
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

// deployment: { name, env, specs, clusterInit?, version?: {options, label, engine}, before?,
// after?, skip? }. A failing deployment never stops the run; the caller prints the summary.
async function runDeployment(deployment) {
  const result = { name: deployment.name, status: "FAIL", startMs: 0, testMs: 0 };
  console.log(`\n==> ${deployment.name}: starting Docker deployment`);
  try {
    if (deployment.before) {
      await deployment.before();
    }
    const startedAt = performance.now();
    try {
      await startDeployment(deployment.name, { clusterInit: deployment.clusterInit });
      if (deployment.version) {
        const { options, engine } = deployment.version;
        await logServerVersion(options, deployment.name, engine);
      }
    } finally {
      result.startMs = performance.now() - startedAt;
    }
    console.log(`==> ${deployment.name}: running tests`);
    const testStart = performance.now();
    try {
      Object.assign(result, await runNodeTest(deployment.specs, deployment.env, deployment.name));
    } finally {
      result.testMs = performance.now() - testStart;
    }
    result.status = result.code === 0 ? "PASS" : "FAIL";
  } catch (err) {
    result.error = err.message;
    console.error(`==> ${deployment.name}: ${err.stack || err.message}`);
  }
  if (result.status === "FAIL") {
    await saveLogs(deployment.name);
  }
  await stopDeployment(deployment.name);
  if (deployment.after) {
    try {
      await deployment.after();
    } catch (err) {
      console.error(`==> ${deployment.name}: cleanup failed: ${err.message}`);
    }
  }
  return result;
}

function printSummary(results) {
  const rows = results.map((r) => [
    r.name,
    r.status,
    r.status === "SKIP" ? "-" : String(r.pass || 0),
    r.status === "SKIP" ? "-" : String(r.fail || 0),
    r.status === "SKIP" ? "-" : seconds(r.testMs),
    r.status === "SKIP" ? "-" : seconds(r.startMs),
    r.coverage ? `${r.coverage.lines} / ${r.coverage.branches} / ${r.coverage.functions}` : "-",
  ]);
  const header = ["deployment", "result", "pass", "fail", "tests", "startup", "runtime l/b/f %"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) =>
    cells
      .map((c, i) => c.padEnd(widths[i]))
      .join("  ")
      .trimEnd();
  console.log("\n==> summary");
  console.log(line(header));
  console.log(line(widths.map((w) => "-".repeat(w))));
  for (const row of rows) {
    console.log(line(row));
  }
  for (const r of results.filter((x) => x.error)) {
    console.log(`${r.name}: ${r.error}`);
  }
}

module.exports = {
  AUTH_PASSWORD,
  AUTH_USERNAME,
  ROOT,
  authEnv,
  authOptions,
  ensureDockerReady,
  exec,
  noauthOptions,
  printSummary,
  pullImagesFor,
  quietRedis,
  run,
  runDeployment,
  runNodeTest,
  saveLogs,
  startDeployment,
  stopDeployment,
  unauthEnv,
};
