"use strict";

// Pure argument, option and reply normalization. No Redis client and no Node-RED runtime here.

// XREADGROUP replies are [[stream, [[id, fields]]]] pairs under legacy mapping but a
// stream-keyed Map/object under replyMapping "resp3". Normalize to the pair shape.
function toPairs(value) {
  if (value instanceof Map) return Array.from(value.entries());
  if (value && typeof value === "object" && !Array.isArray(value)) return Object.entries(value);
  return value;
}

function normalizeEnvName(value) {
  var name = String(value || "").trim();
  var match = name.match(/^\${([^}]+)}$/);
  return match ? match[1] : name;
}

// getSetting is RED.util.getSetting: it reads env vars the Node-RED way (flow, group, global).
function evaluateConnectionOptions(value, valueType, node, getSetting) {
  valueType = valueType || "json";
  if (valueType === "env") {
    var envName = normalizeEnvName(value);
    if (!envName) {
      var missingNameError = new Error("Environment variable name is required");
      missingNameError.statusCode = 400;
      throw missingNameError;
    }
    // The name is echoed in messages: a pasted URI or password must not become one.
    if (!/^[A-Za-z_]\w*$/.test(envName)) {
      var badNameError = new Error("Environment variable name is not valid");
      badNameError.statusCode = 400;
      throw badNameError;
    }
    var envValue = getSetting(node, envName);
    if (envValue === undefined) {
      var envError = new Error("Environment variable " + envName + " is not set");
      envError.statusCode = 400;
      throw envError;
    }
    value = envValue;
  }
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch (e) {
      if (valueType === "env") {
        return value;
      }
      // No parser detail: it can quote part of the value, which may hold a secret.
      e.statusCode = 400;
      e.message = "Invalid Redis connection JSON";
      throw e;
    }
  }
  return value;
}

// Secret merge for redis-config. MUST stay in sync with mergeSecrets in
// resources/redis-editor.js (editor): same paths — single/sentinel `password`, sentinel
// `sentinelPassword`, cluster per-node `nodes[i]`. extractSecrets lives only
// in the editor (oneditsave); the runtime only re-injects credentials.
function mergeSecrets(options, secrets) {
  if (!secrets || typeof secrets !== "object") {
    return options;
  }
  if (Array.isArray(options)) {
    if (Array.isArray(secrets.nodes)) {
      secrets.nodes.forEach(function (pw, i) {
        if (pw && options[i]) {
          options[i].password = pw;
        }
      });
    }
    return options;
  }
  if (options && typeof options === "object") {
    if (Array.isArray(options.sentinels)) {
      if (secrets.password) {
        options.password = secrets.password;
      }
      if (secrets.sentinelPassword) {
        options.sentinelPassword = secrets.sentinelPassword;
      }
    } else if (secrets.password) {
      options.password = secrets.password;
    }
  }
  return options;
}

function parseSecrets(value) {
  if (!value) {
    return {};
  }
  try {
    return JSON.parse(value) || {};
  } catch (e) {
    return {};
  }
}

// ioredis registers several command-specific argument and reply transforms under the exact
// lowercase command name only (ioredis Command.js / replyTransformers.js): HSET/HMSET/MSET/
// MSETNX's field-value object argument mapping, and — guarding RESP3's native map/pair
// replies back into the pre-v6 flat "legacy" shape — HRANDFIELD's WITHVALUES pairs, VSIM's
// WITHSCORES pairs, XREAD/XREADGROUP's per-stream entries, and the ten ioredis sorted-set
// "pair" commands' WITHSCORES pairs. The editor now saves and suggests uppercase command
// names, so dispatch through the lowercase spelling whenever the saved command
// case-insensitively matches one of these — for every other command (including HGETALL,
// whose case-sensitive *reply* transformer is deliberately bypassed by this node today) the
// saved command is sent unchanged.
const CASE_SENSITIVE_TRANSFORM_COMMANDS = new Set([
  "hset",
  "hmset",
  "mset",
  "msetnx",
  "hrandfield",
  "vsim",
  "xread",
  "xreadgroup",
  "zdiff",
  "zinter",
  "zpopmax",
  "zpopmin",
  "zunion",
  "zrandmember",
  "zrange",
  "zrangebyscore",
  "zrevrange",
  "zrevrangebyscore",
]);
function dispatchCommandName(command) {
  var lower = String(command).toLowerCase();
  return CASE_SENSITIVE_TRANSFORM_COMMANDS.has(lower) ? lower : command;
}

// XADD field list from a payload: an object gives its entries in order, an array is used as
// is, anything else is one "value" field.
function xaddFields(p) {
  if (p && typeof p === "object" && !Array.isArray(p)) {
    return Object.entries(p).flat();
  }
  if (Array.isArray(p)) {
    return p;
  }
  return ["value", p != null ? String(p) : ""];
}

module.exports = {
  dispatchCommandName,
  evaluateConnectionOptions,
  mergeSecrets,
  normalizeEnvName,
  parseSecrets,
  toPairs,
  xaddFields,
};
