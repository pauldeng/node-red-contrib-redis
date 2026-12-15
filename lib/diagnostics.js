"use strict";

// The redis-config "Test connection" admin route (R8 redaction, R11 limits).
const Redis = require("ioredis");
const { buildClusterClient, gracefulQuit, isClusterConnection } = require("./connections");
const { evaluateConnectionOptions } = require("./args");

const TEST_CONNECTION_TIMEOUT_MS = 10000;
// Test-connection limits (R11). The route answers within TEST_CONNECTION_TIMEOUT_MS whatever
// the user's options say, and the capped ioredis timeouts bound the cleanup afterwards.
const TEST_TIMEOUT_CAPS = {
  connectTimeout: 5000,
  commandTimeout: 5000,
  sentinelCommandTimeout: 5000,
  disconnectTimeout: 2000,
  slotsRefreshTimeout: 5000,
};
const TEST_NULL_RETRY = ["retryStrategy", "sentinelRetryStrategy", "clusterRetryStrategy"];
const TEST_EVENTS = [
  "wait",
  "connecting",
  "connect",
  "ready",
  "close",
  "reconnecting",
  "end",
  "error",
];
// R8: the only error text the route ever returns or logs. Never free text from an error.
const TEST_ERROR_MESSAGES = {
  ECONNREFUSED: "Connection refused",
  ENOTFOUND: "Host not found",
  ECONNRESET: "Connection reset",
  ETIMEDOUT: "Connection timed out",
  TIMEOUT: "The test did not finish in time",
  NOAUTH: "Authentication failed",
  WRONGPASS: "Authentication failed",
  NOPERM: "Permission denied",
  BAD_PONG: "Redis did not answer PING with PONG",
  ROLE_MISMATCH: "Redis reports another role than requested",
  INVALID_OPTIONS: "Invalid connection options",
  CONNECTION_FAILED: "Connection failed",
};

function testErrorCode(err) {
  const raw = err && typeof err.code === "string" ? err.code : "";
  if (Object.hasOwn(TEST_ERROR_MESSAGES, raw)) {
    return raw;
  }
  const message = String((err && err.message) || "");
  const first = message.split(/[\s:]/)[0];
  if (err && err.name === "ReplyError" && Object.hasOwn(TEST_ERROR_MESSAGES, first)) {
    return first;
  }
  if (/timed out|timeout/i.test(message)) {
    return "ETIMEDOUT";
  }
  return "CONNECTION_FAILED";
}

// Clamps the timeouts that are present (all of them when `fill`) and nulls the retry
// strategies, so a failed test never reconnects.
function capTestOptions(options, fill) {
  const out = Object.assign({}, options);
  for (const [key, cap] of Object.entries(TEST_TIMEOUT_CAPS)) {
    if (fill || key in out) {
      out[key] = typeof out[key] === "number" && out[key] > 0 ? Math.min(out[key], cap) : cap;
    }
  }
  for (const key of TEST_NULL_RETRY) {
    if (fill || key in out) {
      out[key] = null;
    }
  }
  return out;
}

function buildTestRedisClient(options, cluster) {
  if (isClusterConnection(options, cluster)) {
    const seeds = Array.isArray(options)
      ? options.map((seed) => capTestOptions(seed, false))
      : options;
    return buildClusterClient(
      seeds,
      capTestOptions(
        { lazyConnect: true, redisOptions: capTestOptions({ maxRetriesPerRequest: 1 }, true) },
        true
      )
    );
  }
  const caps = { lazyConnect: true, maxRetriesPerRequest: 1 };
  if (typeof options === "string") {
    // The options object comes first: ioredis keeps the first value of each key, so the
    // caps win over URI query values, and the rediss:// TLS default still applies.
    return new Redis(capTestOptions(caps, true), options);
  }
  const capped = capTestOptions(Object.assign(caps, options), true);
  capped.lazyConnect = true;
  return new Redis(capped);
}

function testFailure(code, ctx, started) {
  return {
    success: false,
    code: code,
    message: "Connection test failed: " + TEST_ERROR_MESSAGES[code],
    durationMs: Date.now() - started,
    events: ctx.events,
  };
}

function isSentinelOptions(options, cluster) {
  return (
    !isClusterConnection(options, cluster) &&
    !!options &&
    typeof options === "object" &&
    Array.isArray(options.sentinels)
  );
}

// ioredis skips its own role check when INFO is denied or disabled, so a sentinel config
// always asks ROLE itself. Returns false when ROLE is unavailable, throws on a mismatch.
async function verifySentinelRole(client, options) {
  // "slave-master" prefers a replica and falls back to the master, so either role is right.
  const expected =
    options.role === "slave"
      ? ["slave"]
      : options.role === "slave-master"
        ? ["slave", "master"]
        : ["master"];
  let reply;
  try {
    reply = await client.call("ROLE");
  } catch (err) {
    if (err && err.name === "ReplyError") {
      return false;
    }
    throw err;
  }
  if (!Array.isArray(reply) || !expected.includes(reply[0])) {
    throw Object.assign(new Error("role mismatch"), { code: "ROLE_MISMATCH" });
  }
  return true;
}

// Runs one connect + PING cycle. Always leaves the temporary client closed.
async function testRedisConnection(options, cluster, ctx, started) {
  const client = buildTestRedisClient(options, cluster);
  ctx.client = client;
  for (const name of TEST_EVENTS) {
    client.on(name, (value) => {
      ctx.events.push({ event: name, atMs: Date.now() - started });
      if (name === "error") {
        ctx.lastError = value;
      }
    });
  }
  let closed = false;
  try {
    if (client.status !== "ready") {
      await client.connect();
    }
    const response = await client.ping();
    if (response !== "PONG") {
      throw Object.assign(new Error("bad PONG"), { code: "BAD_PONG" });
    }
    const result = { success: true, response: "PONG" };
    if (isSentinelOptions(options, cluster)) {
      result.roleVerified = await verifySentinelRole(client, options);
    }
    await gracefulQuit(client);
    closed = true;
    result.message = "Connection test passed: PING -> PONG";
    result.durationMs = Date.now() - started;
    result.events = ctx.events;
    return result;
  } finally {
    if (!closed && client.status !== "end") {
      try {
        client.disconnect();
      } catch (_) {}
    }
  }
}

function registerDiagnostics(RED) {
  function logConnectionTestError(node, source, result) {
    const text = [
      "redis-config test connection failed",
      "code: " + result.code,
      "message: " + result.message,
      "options: " + source,
      "events: " + result.events.map((e) => e.event + "@" + e.atMs + "ms").join(", "),
    ].join("\n");
    if (node && typeof node.error === "function") {
      node.error(text, { topic: "redis-config test connection" });
    } else {
      RED.log.warn(text);
    }
  }

  RED.httpAdmin.post(
    "/redis-config/test",
    RED.auth.needsPermission("redis-config.write"),
    async function (req, res) {
      const body = req.body || {};
      const node = body.id ? RED.nodes.getNode(body.id) : null;
      const started = Date.now();
      const ctx = { client: null, events: [], lastError: null };
      let options;
      try {
        options = evaluateConnectionOptions(
          body.options,
          body.optionsType,
          node,
          RED.util.getSetting
        );
      } catch (err) {
        // evaluateConnectionOptions only throws 400 errors with fixed messages.
        const failure = testFailure("INVALID_OPTIONS", ctx, started);
        if (err.statusCode === 400) {
          failure.message = "Connection test failed: " + err.message;
        }
        res.status(400).json(failure);
        return;
      }
      const source = body.optionsType === "env" ? "[env]" : "inline JSON";
      let responded = false;
      const respond = function (result) {
        if (responded) {
          return;
        }
        responded = true;
        res.status(result.success ? 200 : 500).json(result);
        if (!result.success) {
          logConnectionTestError(node, source, result);
        }
      };
      // Route deadline: answer at once, then close the client; a late result only closes it.
      const deadline = AbortSignal.timeout(TEST_CONNECTION_TIMEOUT_MS);
      const onDeadline = function () {
        respond(testFailure("TIMEOUT", ctx, started));
        try {
          if (ctx.client && ctx.client.status !== "end") {
            ctx.client.disconnect();
          }
        } catch (_) {}
      };
      deadline.addEventListener("abort", onDeadline, { once: true });
      try {
        respond(
          await testRedisConnection(
            options,
            isClusterConnection(options, body.cluster),
            ctx,
            started
          )
        );
      } catch (err) {
        let code = testErrorCode(err);
        if (code === "CONNECTION_FAILED" && ctx.lastError) {
          code = testErrorCode(ctx.lastError);
        }
        respond(testFailure(code, ctx, started));
      } finally {
        deadline.removeEventListener("abort", onDeadline);
      }
    }
  );
}

module.exports = { registerDiagnostics };
