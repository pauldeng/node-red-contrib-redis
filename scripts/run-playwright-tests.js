"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const {
  ROOT,
  authOptions,
  ensureDockerReady,
  exec,
  noauthOptions,
  pullImagesFor,
  saveLogs,
  startDeployment,
  stopDeployment,
} = require("./deployment-runner");

const PLAYWRIGHT = path.join(ROOT, "node_modules", ".bin", "playwright");
const DEPLOYMENT = "playwright-editor";
const PLAYWRIGHT_SECONDS = 30 * 60;

function memoryDbEnvIfConfigured() {
  const required = ["MEMORYDB_ENDPOINT", "MEMORYDB_PORT", "MEMORYDB_USERNAME", "MEMORYDB_PASSWORD"];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    return {
      MEMORYDB_PLAYWRIGHT_ENABLED: "0",
      MEMORYDB_PLAYWRIGHT_SKIP_REASON: `missing ${missing.join(", ")}`,
    };
  }
  return { MEMORYDB_PLAYWRIGHT_ENABLED: "1" };
}

async function main() {
  try {
    try {
      await fs.access(PLAYWRIGHT);
    } catch {
      throw new Error("Playwright is not installed. Run npm install first.");
    }

    await ensureDockerReady();
    await pullImagesFor([DEPLOYMENT]);

    console.log("\n==> playwright-editor: starting Docker deployment");
    try {
      await startDeployment(DEPLOYMENT, { clusterInit: true });
      console.log("==> playwright-editor: running browser tests");
      const clusterOptions = JSON.stringify([authOptions(7000), authOptions(7001)]);
      const { code } = await exec(PLAYWRIGHT, ["test", "--config", "playwright.config.js", ...process.argv.slice(2)], {
        env: Object.assign(
          {
            REDIS_PLAYWRIGHT_NOAUTH_OPTIONS: JSON.stringify(noauthOptions(6379)),
            REDIS_PLAYWRIGHT_AUTH_ENV: "NODE_RED_REDIS_PLAYWRIGHT_AUTH_OPTIONS",
            REDIS_PLAYWRIGHT_CLUSTER_ENV: "NODE_RED_REDIS_PLAYWRIGHT_CLUSTER_OPTIONS",
            NODE_RED_REDIS_PLAYWRIGHT_AUTH_OPTIONS: JSON.stringify(authOptions(6380)),
            NODE_RED_REDIS_PLAYWRIGHT_CLUSTER_OPTIONS: clusterOptions,
          },
          memoryDbEnvIfConfigured()
        ),
        seconds: PLAYWRIGHT_SECONDS,
      });
      if (code !== 0) {
        throw new Error(`playwright exited with ${code}`);
      }
    } catch (err) {
      await saveLogs(DEPLOYMENT);
      throw err;
    } finally {
      await stopDeployment(DEPLOYMENT);
    }
  } catch (err) {
    console.error(err.stack || err.message || err);
    process.exitCode = 1;
  }
}

main();
