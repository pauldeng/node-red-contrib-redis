module.exports = function (RED) {
  "use strict";
  const Redis = require("ioredis");
  const path = require("node:path");
  const { setTimeout: timerSleep } = require("node:timers/promises");
  const { EventEmitter, on, once } = require("node:events");
  let connections = {};
  let usedConn = {};

  const GRACEFUL_QUIT_TIMEOUT_MS = 2000;
  const TEST_CONNECTION_TIMEOUT_MS = 10000;
  const BLOCKING_RETRY_BASE_MS = 250;
  const BLOCKING_RETRY_CAP_MS = 5000;

  // Equal-jitter capped exponential backoff for supervised blocking-input loops.
  // Never returns 0, so an immediately-rejecting command cannot become a busy loop.
  function blockingBackoffDelay(attempt) {
    const ceil = Math.min(BLOCKING_RETRY_CAP_MS, BLOCKING_RETRY_BASE_MS * Math.pow(2, attempt));
    const half = ceil / 2;
    return Math.floor(half + Math.random() * half);
  }

  // XREADGROUP replies are [[stream, [[id, fields]]]] pairs under legacy mapping but a
  // stream-keyed Map/object under replyMapping "resp3". Normalize to the pair shape.
  function toPairs(value) {
    if (value instanceof Map) return Array.from(value.entries());
    if (value && typeof value === "object" && !Array.isArray(value)) return Object.entries(value);
    return value;
  }

  // Interruptible backoff sleep: the node's close handler aborts the signal, which rejects
  // with an AbortError that the retry loops catch.
  async function blockingSleep(ms, signal) {
    await timerSleep(ms, undefined, { signal });
  }

  // Attaches ioredis connection-event listeners to drive node.status.
  // Returns a cleanup function that removes all attached listeners.
  // onReady is optional; defaults to showing green "connected".
  function attachStatusListeners(node, client, onReady) {
    // Shared config connections can legitimately have many node status listeners.
    client.setMaxListeners(0);
    var _onReady =
      onReady ||
      function () {
        node.status({ fill: "green", shape: "dot", text: "connected" });
      };
    var onError = function (e) {
      node.status({ fill: "red", shape: "ring", text: e.message });
    };
    var onClose = function () {
      node.status({ fill: "yellow", shape: "ring", text: "disconnected" });
    };
    var onReconnecting = function () {
      node.status({ fill: "yellow", shape: "ring", text: "reconnecting" });
    };
    var onEnd = function () {
      node.status({ fill: "red", shape: "ring", text: "disconnected" });
    };

    client.on("ready", _onReady);
    client.on("error", onError);
    client.on("close", onClose);
    client.on("reconnecting", onReconnecting);
    client.on("end", onEnd);

    // Set status immediately based on the client's current state (handles shared connections).
    var s = client.status;
    if (s === "ready") {
      _onReady();
    } else if (s === "end") {
      onEnd();
    } else if (s === "reconnecting") {
      onReconnecting();
    } else {
      node.status({ fill: "yellow", shape: "ring", text: "connecting" });
    }

    return function () {
      client.removeListener("ready", _onReady);
      client.removeListener("error", onError);
      client.removeListener("close", onClose);
      client.removeListener("reconnecting", onReconnecting);
      client.removeListener("end", onEnd);
    };
  }

  function buildClusterClient(clusterOptions, clientOptions) {
    if (Array.isArray(clusterOptions)) {
      var identityNode = clusterOptions.find(function (nodeOptions) {
        return nodeOptions && nodeOptions.dnsLookupStrategy === "identity";
      });
      var authNode = clusterOptions.find(function (nodeOptions) {
        return (
          nodeOptions &&
          (nodeOptions.username ||
            nodeOptions.password ||
            Object.prototype.hasOwnProperty.call(nodeOptions, "tls"))
        );
      });
      var startupNodes = clusterOptions.map(function (nodeOptions) {
        var startupNode = Object.assign({}, nodeOptions);
        delete startupNode.dnsLookupStrategy;
        return startupNode;
      });

      var clusterClientOptions = Object.assign({}, clientOptions || {});
      if (authNode) {
        clusterClientOptions.redisOptions = Object.assign(
          {},
          clusterClientOptions.redisOptions || {}
        );
        if (authNode.username) {
          clusterClientOptions.redisOptions.username = authNode.username;
        }
        if (authNode.password) {
          clusterClientOptions.redisOptions.password = authNode.password;
        }
        if (Object.prototype.hasOwnProperty.call(authNode, "tls")) {
          clusterClientOptions.redisOptions.tls = authNode.tls === true ? {} : authNode.tls;
        }
      }

      if (identityNode) {
        clusterClientOptions.dnsLookup = function (address, callback) {
          callback(null, address);
        };
        clusterClientOptions.redisOptions = clusterClientOptions.redisOptions || {};
        if (!Object.prototype.hasOwnProperty.call(clusterClientOptions.redisOptions, "tls")) {
          clusterClientOptions.redisOptions.tls = {};
        }
      }

      return new Redis.Cluster(startupNodes, clusterClientOptions);
    }
    if (clientOptions) {
      return new Redis.Cluster(clusterOptions, clientOptions);
    }
    return new Redis.Cluster(clusterOptions);
  }

  function isClusterConnection(options, cluster) {
    return cluster === true || cluster === "true" || Array.isArray(options);
  }

  function buildRedisClient(options, cluster) {
    if (isClusterConnection(options, cluster)) {
      return buildClusterClient(options);
    }
    return new Redis(withMaintNotificationsCompat(options));
  }

  // ioredis 6.1 pauses writes during a maintenance handoff (MOVING). With the user option
  // enableOfflineQueue:false that rejects a write on a ready client, which 3.x did not do.
  // Keep the 3.x behavior unless the user chose a maintNotifications value.
  function withMaintNotificationsCompat(options) {
    if (
      options &&
      typeof options === "object" &&
      options.enableOfflineQueue === false &&
      !("maintNotifications" in options)
    ) {
      return Object.assign({}, options, { maintNotifications: "disabled" });
    }
    return options;
  }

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

  function normalizeEnvName(value) {
    var name = String(value || "").trim();
    var match = name.match(/^\${([^}]+)}$/);
    return match ? match[1] : name;
  }

  function evaluateConnectionOptions(value, valueType, node) {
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
      var envValue = RED.util.getSetting(node, envName);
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
    const expected = options.role === "slave" ? "slave" : "master";
    let reply;
    try {
      reply = await client.call("ROLE");
    } catch (err) {
      if (err && err.name === "ReplyError") {
        return false;
      }
      throw err;
    }
    if (!Array.isArray(reply) || reply[0] !== expected) {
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

  // Secret merge for redis-config. MUST stay in sync with mergeSecrets in
  // redis.html (editor): same paths — single/sentinel `password`, sentinel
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

  function RedisConfig(n) {
    RED.nodes.createNode(this, n);
    this.name = n.name;
    this.cluster = isClusterConnection(undefined, n.cluster);
    this.optionsType = n.optionsType || "json";
    try {
      this.options = evaluateConnectionOptions(n.options, this.optionsType, this);
      if (this.optionsType !== "env") {
        this.options = mergeSecrets(
          this.options,
          parseSecrets(this.credentials && this.credentials.secrets)
        );
      }
      this.cluster = isClusterConnection(this.options, this.cluster);
    } catch (err) {
      this.options = undefined;
      this.error(err.message, null);
    }
  }
  RED.nodes.registerType("redis-config", RedisConfig, {
    credentials: {
      secrets: { type: "text" },
    },
  });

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
        options = evaluateConnectionOptions(body.options, body.optionsType, node);
      } catch (err) {
        // evaluateConnectionOptions only throws 400 errors with fixed messages.
        const failure = testFailure("INVALID_OPTIONS", ctx, started);
        if (err.statusCode === 400) {
          failure.message = "Connection test failed: " + err.message;
        }
        res.status(400).json(failure);
        return;
      }
      const source =
        body.optionsType === "env" ? "[env:" + normalizeEnvName(body.options) + "]" : "inline JSON";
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

  function RedisIn(n) {
    RED.nodes.createNode(this, n);
    this.server = RED.nodes.getNode(n.server);
    this.command = n.command;
    this.name = n.name;
    this.topic = n.topic;
    this.groupname = n.groupname;
    this.consumername = n.consumername;
    this.obj = n.obj;
    this.timeout = n.timeout;
    let node = this;

    // Validate before getConn so a bad configuration never opens a connection.
    let stream, lastid;
    if (node.command === "xreadgroup") {
      // Stream IDs (">", "$", "0", "123-0") can never contain a colon, so splitting at
      // the FINAL colon is an unambiguous, fully backward-compatible separator: it lets
      // the stream key itself contain colons (e.g. "app:events:log") while a plain
      // single-colon topic behaves exactly as before.
      const topic = String(node.topic ?? "");
      const lastColonIdx = topic.lastIndexOf(":");
      stream = lastColonIdx >= 0 ? topic.slice(0, lastColonIdx) : "";
      lastid = lastColonIdx >= 0 ? topic.slice(lastColonIdx + 1) : "";
      if (!stream || !lastid) {
        node.error(
          'redis-in xreadgroup: Topic must be "<stream-key>:<id>" with both parts non-empty (got "' +
            topic +
            '").'
        );
        node.status({ fill: "red", shape: "ring", text: "invalid topic" });
        return;
      }
    }
    // An absent or empty timeout means 0 (block without limit). Redis accepts a fraction.
    let blockTimeout = 0;
    if (!["subscribe", "psubscribe", "xreadgroup"].includes(node.command)) {
      blockTimeout = node.timeout == null || node.timeout === "" ? 0 : Number(node.timeout);
      if (!Number.isFinite(blockTimeout) || blockTimeout < 0) {
        node.error(
          "redis-in " +
            node.command +
            ": Timeout must be a number of seconds, 0 or more (got " +
            JSON.stringify(node.timeout) +
            ")."
        );
        node.status({ fill: "red", shape: "ring", text: "invalid timeout" });
        return;
      }
    }

    let client = getConn(this.server, n.id);
    let running = true;
    const retry = new AbortController();

    let removeListeners = attachStatusListeners(node, client);

    node.on("close", async (undeploy, done) => {
      removeListeners();
      client.removeListener("ready", subscribeTopic);
      node.status({});
      running = false;
      retry.abort();
      // Blocking commands (BLPOP/XREADGROUP BLOCK 0) queue QUIT behind themselves
      // and never release the socket — skip QUIT and disconnect immediately so the
      // in-flight command errors, the while loop sees !running and exits cleanly.
      await disconnect(node.id, true);
      client = null;
      done();
    });

    // SUBSCRIBE/PSUBSCRIBE can be refused while the socket itself stays healthy (an ACL
    // user without pubsub access), so a discarded rejection leaves the node green and
    // permanently silent. Report the failure and mark the node red instead.
    const subscribeTopic = async function () {
      try {
        await client[node.command](node.topic);
        if (running) {
          node.status({ fill: "green", shape: "dot", text: "subscribed" });
        }
      } catch (err) {
        if (!running) {
          return;
        }
        node.error(err);
        node.status({ fill: "red", shape: "ring", text: "subscribe failed" });
      }
    };

    // The initial SUBSCRIBE/PSUBSCRIBE is issued right after getConn(), before the client
    // has reached "ready". The default enableOfflineQueue:true queues it until then, but a
    // user-configured enableOfflineQueue:false rejects it immediately instead — wait for
    // "ready" first so both configurations subscribe the same way. A lazy client cannot
    // emit "ready" until connect() or a command starts it, so explicitly start that one
    // connection after installing the listener. Every reconnect after this first one is
    // covered by ioredis's own auto-resubscription.
    const connectLazyClient = async function () {
      try {
        await client.connect();
      } catch (err) {
        // attachStatusListeners and the config node already report retryable connection
        // errors. Only surface a terminal failure here; the ready listener intentionally
        // remains installed while ioredis is reconnecting.
        if (running && client.status === "end") {
          node.error(err);
          node.status({ fill: "red", shape: "ring", text: "connect failed" });
        }
      }
    };

    const runInitialSubscribe = function () {
      if (client.status === "ready") {
        subscribeTopic();
      } else {
        client.once("ready", subscribeTopic);
        if (client.status === "wait") {
          void connectLazyClient();
        }
      }
    };

    // JSON-parse a pub/sub message when obj is set; fall back to the raw string.
    const parse = function (message) {
      if (!node.obj) {
        return message;
      }
      try {
        return JSON.parse(message);
      } catch (err) {
        return message;
      }
    };

    if (node.command === "psubscribe") {
      client.on("pmessage", function (pattern, channel, message) {
        if (!running) return;
        node.send({ pattern: pattern, topic: channel, payload: parse(message) });
      });
      runInitialSubscribe();
    } else if (node.command === "subscribe") {
      client.on("message", function (channel, message) {
        if (!running) return;
        node.send({ topic: channel, payload: parse(message) });
      });
      runInitialSubscribe();
    } else if (node.command === "xreadgroup") {
      (async () => {
        let attempt = 0;
        // An id other than ">" reads this consumer's pending list. Redis ignores BLOCK for
        // it and returns at once, so replay it in batches, advancing the id, then follow ">".
        let id = lastid;
        while (running) {
          try {
            const data = await client.xreadgroup(
              "GROUP",
              node.groupname,
              node.consumername,
              "COUNT",
              100,
              "BLOCK",
              0,
              "STREAMS",
              stream,
              id
            );
            if (!running) return;
            if (attempt > 0) {
              node.status({ fill: "green", shape: "dot", text: "connected" });
            }
            attempt = 0;
            let received = 0;
            let lastMessageId = id;
            if (data) {
              toPairs(data).forEach(function (streamResult) {
                const streamName = streamResult[0];
                const messages = toPairs(streamResult[1]);
                messages.forEach(function (message) {
                  const messageId = message[0];
                  const body = message[1];
                  received += 1;
                  lastMessageId = messageId;
                  const msg = { stream: streamName, messageId: messageId };
                  if (body == null) {
                    // A pending entry that XDEL removed has no body.
                    msg.payload = null;
                    msg.deleted = true;
                  } else {
                    const keyValues = Array.isArray(body) ? body : toPairs(body).flat();
                    if (node.obj) {
                      msg.payload = {};
                      for (let i = 0; i < keyValues.length; i += 2) {
                        msg.payload[keyValues[i]] = keyValues[i + 1];
                      }
                    } else {
                      msg.payload = keyValues;
                    }
                  }
                  node.send(msg);
                });
              });
            }
            if (id !== ">") {
              id = received > 0 ? lastMessageId : ">";
            }
          } catch (err) {
            if (!running) return;
            attempt += 1;
            if (err.message && err.message.startsWith("NOGROUP")) {
              node.warn(
                'Consumer group "' +
                  node.groupname +
                  '" not found on stream "' +
                  stream +
                  '". Retrying — run the setup step (XGROUP CREATE) to create it.'
              );
            } else {
              node.warn("redis-in xreadgroup error, retrying: " + err.message);
            }
            node.status({ fill: "yellow", shape: "ring", text: "retrying" });
            try {
              await blockingSleep(blockingBackoffDelay(attempt), retry.signal);
            } catch (abort) {
              return;
            }
          }
        }
      })();
    } else {
      (async () => {
        let attempt = 0;
        while (running) {
          try {
            const data = await client[node.command](node.topic, blockTimeout);
            if (!running) return;
            if (attempt > 0) {
              node.status({ fill: "green", shape: "dot", text: "connected" });
            }
            attempt = 0;
            if (data !== null && data.length >= 2) {
              var payload = null;
              var topic = data[0] || node.topic;
              try {
                if (node.command === "bzpopmin" || node.command === "bzpopmax") {
                  // data: [key, member, score]
                  let member = data[1];
                  if (node.obj) {
                    try {
                      member = JSON.parse(data[1]);
                    } catch (e) {}
                  }
                  payload = { member: member, score: parseFloat(data[2]) };
                } else if (node.obj) {
                  payload = JSON.parse(data[1]);
                } else {
                  payload = data[1];
                }
              } catch (err) {
                payload = data[1];
              } finally {
                node.send({
                  topic: topic,
                  payload: payload,
                });
              }
            }
          } catch (e) {
            if (!running) break;
            attempt += 1;
            node.warn("redis-in " + node.command + " error, retrying: " + e.message);
            node.status({ fill: "yellow", shape: "ring", text: "retrying" });
            try {
              await blockingSleep(blockingBackoffDelay(attempt), retry.signal);
            } catch (abort) {
              return;
            }
          }
        }
      })();
    }
  }

  RED.nodes.registerType("redis-in", RedisIn);

  function RedisOut(n) {
    RED.nodes.createNode(this, n);
    this.server = RED.nodes.getNode(n.server);
    this.command = n.command;
    this.name = n.name;
    this.topic = n.topic;
    this.obj = n.obj;
    var node = this;

    let id = n.server;
    let client = getConn(this.server, id);
    let removeListeners = attachStatusListeners(node, client);

    node.on("close", async function (done) {
      removeListeners();
      node.status({});
      await disconnect(id);
      client = null;
      done();
    });

    node.on("input", async function (msg, send, done) {
      var topic;
      if (msg.topic !== undefined && msg.topic !== "") {
        topic = msg.topic;
      } else {
        topic = node.topic;
      }
      if (topic === "") {
        done(new Error("Missing topic, please send topic on msg or set Topic on node."));
      } else {
        try {
          if (node.command === "xadd") {
            let fields;
            const p = msg.payload;
            if (p && typeof p === "object" && !Array.isArray(p)) {
              fields = Object.entries(p).flat();
            } else if (Array.isArray(p)) {
              fields = p;
            } else {
              fields = ["value", p != null ? String(p) : ""];
            }
            await client.xadd(topic, "*", ...fields);
          } else if (node.command === "zadd") {
            const p = msg.payload;
            if (p && typeof p === "object" && !Array.isArray(p) && "score" in p) {
              const member = node.obj ? JSON.stringify(p.member) : String(p.member);
              await client.zadd(topic, p.score, member);
            } else if (Array.isArray(p)) {
              await client.zadd(topic, ...p);
            } else {
              done(new Error("zadd requires payload {score, member} or [score, member, ...]"));
              return;
            }
          } else if (node.obj) {
            await client[node.command](topic, JSON.stringify(msg.payload));
          } else {
            await client[node.command](topic, msg.payload);
          }
          done();
        } catch (err) {
          done(err);
        }
      }
    });
  }
  RED.nodes.registerType("redis-out", RedisOut);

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

  function RedisCmd(n) {
    RED.nodes.createNode(this, n);
    this.server = RED.nodes.getNode(n.server);
    this.command = n.command;
    this.name = n.name;
    this.topic = n.topic;
    this.params = n.params;
    var node = this;
    this.block = n.block || false;
    let id = this.block ? n.id : n.server;

    // Parsed once; a parse error is reported only when a message actually uses Params.
    const command = dispatchCommandName(node.command);
    let staticArgs = [];
    let paramsError = null;
    if (node.params && node.params !== "" && node.params !== "[]" && node.params !== "{}") {
      try {
        // A saved `null` Params retains its historical meaning of "no static argument";
        // passed through as-is, ioredis would stringify it into a literal empty-string
        // argument instead.
        const parsed = JSON.parse(node.params);
        staticArgs = parsed === null ? [] : [parsed];
      } catch (e) {
        paramsError = new Error("redis-command: configured Params is not valid JSON: " + e.message);
      }
    }
    // SELECT on the shared connection changes the database for every node on the config.
    let selectWarning = !node.block && String(node.command).toLowerCase() === "select";

    let client = getConn(this.server, id);
    let removeListeners = attachStatusListeners(node, client);

    node.on("close", async function (done) {
      removeListeners();
      node.status({});
      await disconnect(id, node.block);
      client = null;
      done();
    });

    node.on("input", async function (msg, send, done) {
      let topic = undefined;

      if (msg.topic !== undefined && msg.topic !== "") {
        topic = msg.topic;
      } else if (node.topic && node.topic !== "") {
        topic = node.topic;
      }

      // Explicit iff not undefined/null, so falsy-but-meaningful values (0, false, "")
      // are sent as real arguments instead of being dropped. undefined/null/absent fall
      // back to the node's configured static Params, matching historical behavior.
      let payloadArgs;
      if (msg.payload !== undefined && msg.payload !== null) {
        if (Array.isArray(msg.payload)) {
          // ioredis flattens array arguments, so an empty array contributes zero
          // arguments on the wire — an explicit "no extra arguments" payload.
          payloadArgs = [msg.payload];
        } else if (typeof msg.payload === "object") {
          // Preserve non-empty objects as one argument so ioredis's per-command
          // transforms (e.g. HSET/MSET field-value mapping) still apply. An empty
          // object is an explicit zero-argument payload — never stringify it.
          payloadArgs = Object.keys(msg.payload).length > 0 ? [msg.payload] : [];
        } else {
          payloadArgs = [msg.payload];
        }
      } else if (paramsError) {
        done(paramsError);
        return;
      } else {
        payloadArgs = staticArgs;
      }

      const callArgs = [];
      if (topic !== undefined) {
        callArgs.push(topic);
      }
      callArgs.push(...payloadArgs);

      if (selectWarning) {
        selectWarning = false;
        node.warn(
          "SELECT changes the database for every node that uses this Redis config. " +
            "Use the db option of the config node, or Block mode."
        );
      }
      try {
        const res = await client.call(command, ...callArgs);
        msg.payload = res;
        send(msg);
        done();
      } catch (err) {
        done(err);
      }
    });
  }
  RED.nodes.registerType("redis-command", RedisCmd);

  // Redis error replies use stable, fixed-case prefixes ("NOSCRIPT ...",
  // "ERR Function not found ..."). Anchor on the prefix so a user script or
  // function whose own error merely CONTAINS the phrase never triggers
  // recovery (which would re-execute a possibly non-idempotent call).
  function redisErrorStartsWith(err, prefix) {
    return !!(err && typeof err.message === "string" && err.message.startsWith(prefix));
  }

  function RedisLua(n) {
    RED.nodes.createNode(this, n);
    this.server = RED.nodes.getNode(n.server);
    this.func = n.func;
    this.name = n.name;
    this.keyval = n.keyval;
    this.stored = n.stored;
    this.mode = n.mode || "script";
    // Strict boolean: hand-edited flow JSON may carry the string "false",
    // which must not silently enable the read-only command variants.
    this.readonly = n.readonly === true || n.readonly === "true";
    this.fname = typeof n.fname === "string" ? n.fname.trim() : "";
    // Validated once: function mode needs a library source and a function name.
    this.hasLibSource = !!(n.func && String(n.func).trim());
    this.sha1 = "";
    this.libname = "";
    var node = this;
    this.block = n.block || false;
    let id = this.block ? n.id : n.server;

    let client = getConn(this.server, id);

    // FUNCTION LOAD/SCRIPT LOAD are node-local. In cluster mode the load must
    // reach every master so an FCALL/EVALSHA routed to any shard can resolve;
    // standalone/sentinel has a single target. Loads run in parallel.
    // All-or-nothing on purpose: a partial cluster load is reported (and
    // logged) as a failure rather than silently serving only some shards.
    const loadLibraryOn = async function () {
      const targets = typeof client.nodes === "function" ? client.nodes("master") : [client];
      if (targets.length === 0) {
        throw new Error("no Redis master available");
      }
      // One call per master, started without await; each emits its result. Fail at the first
      // rejection, succeed when every master loaded.
      const results = new EventEmitter();
      const loadOn = async (c, index) => {
        try {
          results.emit("result", {
            index,
            ok: true,
            name: await c.function("load", "replace", node.func),
          });
        } catch (err) {
          results.emit("result", { index, ok: false, err });
        }
      };
      const names = [];
      const iterator = on(results, "result");
      targets.forEach((c, index) => loadOn(c, index));
      for await (const [r] of iterator) {
        if (!r.ok) throw r.err;
        names[r.index] = r.name;
        if (Object.keys(names).length === targets.length) return names[0];
      }
    };

    // Coalesces concurrent reloads (recovery path): N in-flight messages that
    // all hit "function not found" share one FUNCTION LOAD round instead of
    // issuing one per message.
    let loading = false;
    const loadEvents = new EventEmitter();
    loadEvents.setMaxListeners(0);
    const runSharedLoad = async function () {
      let r;
      try {
        r = { ok: true, value: await loadLibraryOn() };
      } catch (err) {
        r = { ok: false, err };
      }
      loading = false;
      loadEvents.emit("loaded", r);
    };
    const reloadLibrary = async function () {
      if (!loading) {
        loading = true;
        runSharedLoad(); // not awaited; it always yields before it emits
      }
      const [r] = await once(loadEvents, "loaded");
      if (r.ok) return r.value;
      throw r.err;
    };
    // Set first in the close handler: a closed node reports nothing and starts no recovery.
    let closed = false;

    // On every "ready" (including reconnects) reload, since Redis is volatile
    // and a reconnected/replaced server may have lost the script/library.
    const loadLibrary = async function () {
      if (!node.hasLibSource) {
        node.status({ fill: "red", shape: "dot", text: "no library source" });
        return;
      }
      if (!node.fname) {
        node.status({ fill: "red", shape: "dot", text: "missing function name" });
        return;
      }
      try {
        const name = await loadLibraryOn();
        if (closed) return;
        node.libname = name;
        node.status({ fill: "green", shape: "dot", text: "library loaded" });
      } catch (err) {
        if (closed) return;
        node.status({ fill: "red", shape: "dot", text: "library not loaded" });
        // Surface the FUNCTION LOAD failure (e.g. a Lua compile error or a
        // missing #!lua shebang) — the status text alone is not actionable.
        node.error(err);
      }
    };

    const loadScript = async function () {
      try {
        const sha1 = await client.script("load", node.func);
        if (closed) return;
        node.sha1 = sha1;
        node.status({ fill: "green", shape: "dot", text: "script loaded" });
      } catch (err) {
        if (closed) return;
        node.status({ fill: "red", shape: "dot", text: "script not loaded" });
        // Surface the SCRIPT LOAD failure (e.g. a Lua compile error) — the
        // status text alone is not actionable. Matches loadLibrary above.
        node.error(err);
      }
    };

    let removeListeners;
    if (node.mode === "function") {
      removeListeners = attachStatusListeners(node, client, loadLibrary);
    } else if (node.stored) {
      removeListeners = attachStatusListeners(node, client, loadScript);
    } else {
      removeListeners = attachStatusListeners(node, client);
    }

    node.on("close", async function (done) {
      closed = true;
      removeListeners();
      node.status({});
      await disconnect(id);
      client = null;
      done();
    });

    node.on("input", async function (msg, send, done) {
      if (closed) {
        done(new Error("redis-lua-script node is closed"));
        return;
      }

      // Fail fast on configuration errors — no Redis round-trip, no status
      // writes here (connection status is owned by the listeners; the on-ready
      // loader already shows the matching red configuration status).
      if (node.mode === "function" && !node.hasLibSource) {
        done(Error("Function mode requires a library source"));
        return;
      }
      if (node.mode === "function" && !node.fname) {
        done(Error("Function mode requires a function name"));
        return;
      }
      if (node.keyval > 0 && !Array.isArray(msg.payload)) {
        done(Error("Payload is not Array"));
        return;
      }
      // Keys=0: absent/null must contribute zero ARGV ([].concat(undefined)
      // appends one element). A plain object would coerce to the useless string
      // "[object Object]" — reject it. Scalars and Buffer remain a single ARGV.
      if (
        msg.payload !== undefined &&
        msg.payload !== null &&
        typeof msg.payload === "object" &&
        !Array.isArray(msg.payload) &&
        !Buffer.isBuffer(msg.payload)
      ) {
        done(Error("Payload is not Array"));
        return;
      }

      // [leadingArg, numkeys, ...keysAndArgs]; ioredis flattens the array.
      const argsWith = (head) =>
        msg.payload === undefined || msg.payload === null
          ? [head, node.keyval]
          : [head, node.keyval].concat(msg.payload);

      try {
        let res;
        if (node.mode === "function") {
          // FCALL/FCALL_RO invoke a registered function by name. If the library
          // was FUNCTION FLUSH/DELETE'd out of band, reload once and retry,
          // mirroring the stored-script NOSCRIPT recovery.
          const fcallCmd = node.readonly ? "fcall_ro" : "fcall";
          try {
            res = await client[fcallCmd](argsWith(node.fname));
          } catch (err) {
            if (!closed && redisErrorStartsWith(err, "ERR Function not found")) {
              const name = await reloadLibrary();
              if (closed) throw err;
              node.libname = name;
              node.status({ fill: "green", shape: "dot", text: "library loaded" });
              res = await client[fcallCmd](argsWith(node.fname));
            } else {
              throw err;
            }
          }
        } else if (node.stored) {
          // Stored scripts prefer EVALSHA(_RO) to avoid resending the body. A
          // NOSCRIPT means the SHA1 is no longer cached — fall back to the
          // matching EVAL variant (EVAL_RO stays read-only) which re-caches it.
          const evalshaCmd = node.readonly ? "evalsha_ro" : "evalsha";
          try {
            res = await client[evalshaCmd](argsWith(node.sha1));
          } catch (err) {
            if (!closed && redisErrorStartsWith(err, "NOSCRIPT")) {
              const evalCmd = node.readonly ? "eval_ro" : "eval";
              res = await client[evalCmd](argsWith(node.func));
            } else {
              throw err;
            }
          }
        } else {
          // Ship the full body with EVAL/EVAL_RO so Redis caches it under its SHA1.
          const evalCmd = node.readonly ? "eval_ro" : "eval";
          res = await client[evalCmd](argsWith(node.func));
        }
        msg.payload = res;
        send(msg);
        done();
      } catch (err) {
        done(err);
      }
    });
  }
  RED.nodes.registerType("redis-lua-script", RedisLua);

  // Resolve the context store the way Node-RED does (runtime/lib/nodes/context/index.js),
  // then classify its module. Only Node-RED's built-in `localfilesystem` is refused: it would
  // write the client, and the passwords in its options, to disk.
  const CONTEXT_DIR = "/n/context"; // string modules are required relative to Node-RED's context folder
  function nodeRedContextModule(name) {
    try {
      const paths = [].concat(require.main ? require.main.paths : [], module.paths);
      return require(
        require.resolve("@node-red/runtime/lib/nodes/context/" + name, { paths: paths })
      );
    } catch (e) {
      return undefined;
    }
  }
  function storeKind(spec) {
    const mod = spec && spec.module;
    if (typeof mod === "string") {
      const resolved = path.posix.resolve(CONTEXT_DIR, "./" + mod).replace(/\.js$/, "");
      if (resolved === CONTEXT_DIR + "/memory") {
        return "memory";
      }
      return resolved === CONTEXT_DIR + "/localfilesystem" ? "file" : "other";
    }
    if (mod && mod === nodeRedContextModule("memory")) {
      return "memory";
    }
    return mod && mod === nodeRedContextModule("localfilesystem") ? "file" : "other";
  }
  // Returns { name, kind } for the store Node-RED uses for `qualifier` (or the default).
  function resolveContextStore(qualifier) {
    const cfg = (RED.settings && RED.settings.contextStorage) || {};
    const keys = Object.keys(cfg).filter((k) => k !== "_");
    // Node-RED ignores `_` and a string `default` is an alias, not a store.
    const aliasDefault = typeof cfg.default === "string";
    const names = keys.filter((k) => !(aliasDefault && k === "default"));
    let def = { name: "_", kind: "memory" };
    if (keys.length) {
      const target =
        cfg.default !== undefined ? (aliasDefault ? cfg.default : "default") : names[0];
      if (target !== "_" && names.includes(target)) {
        def = { name: target, kind: storeKind(cfg[target]) };
      }
    }
    const hit = qualifier && names.includes(qualifier) ? qualifier : null;
    const chosen = hit ? { name: hit, kind: storeKind(cfg[hit]) } : def;
    return { name: chosen.name, kind: chosen.kind, names: names, cfg: cfg };
  }

  function RedisInstance(n) {
    RED.nodes.createNode(this, n);
    this.server = RED.nodes.getNode(n.server);
    this.location = n.location;
    this.name = n.name;
    this.topic = n.topic;
    let id = n.id;
    var node = this;

    const qualifier = RED.util.parseContextStore(String(n.topic || "")).store;
    let store = resolveContextStore(qualifier);
    if (!qualifier && store.kind === "file") {
      // Fallback: the first built-in memory store, never a custom store.
      const mem = store.names.find((k) => storeKind(store.cfg[k]) === "memory");
      store = mem ? { name: mem, kind: "memory" } : store;
    }
    if (store.kind === "file") {
      const message =
        "redis-instance: the context store " +
        (qualifier ? '"' + qualifier + '"' : "default") +
        " uses localfilesystem; the Redis client and its credentials are not stored. " +
        "Add a memory store to contextStorage" +
        (qualifier ? " or remove the store qualifier from the topic" : "") +
        ".";
      node.status({ fill: "red", shape: "ring", text: "context store refused" });
      node.error(message);
      return;
    }
    const storeName = store.name;
    let client = getConn(this.server, id);

    try {
      this.context()[node.location].set(node.topic, client, storeName);
    } catch (e) {
      node.warn("redis-instance: failed to store client in context: " + e.message);
    }
    let removeListeners = attachStatusListeners(node, client);

    node.on("close", async function (done) {
      removeListeners();
      node.status({});
      try {
        const ctx = this.context()[node.location];
        if (ctx.get(node.topic, storeName) === client) {
          ctx.set(node.topic, null, storeName);
        }
      } catch (e) {}
      await disconnect(id);
      client = null;
      done();
    });
  }
  RED.nodes.registerType("redis-instance", RedisInstance);

  // Always throws or returns a usable, connected client — never `undefined` — so no
  // caller ever attaches listeners or handlers to a missing client.
  function getConn(config, id) {
    if (connections[id]) {
      usedConn[id]++;
      return connections[id];
    }

    if (!config) {
      throw new Error(
        'Missing redis-config: no configuration node found for id "' +
          id +
          "\". Check that this node's Server field points to an existing Redis configuration node."
      );
    }

    let options = config.options;

    if (!options) {
      let message =
        'redis-config "' +
        (config.name || config.id) +
        '" has no usable connection options - missing or invalid Options ' +
        "(are you upgrading from an old version?).";
      config.error(message, null);
      throw new Error(message);
    }
    try {
      connections[id] = buildRedisClient(options, config.cluster);

      connections[id].on("error", (e) => {
        config.error(e, null);
      });

      if (usedConn[id] === undefined) {
        usedConn[id] = 1;
      }
      return connections[id];
    } catch (e) {
      config.error(e.message, null);
      throw e;
    }
  }

  // Sends QUIT so in-flight replies drain before the socket closes.
  // Skipped when the connection is not ready (bad host, reconnecting) to avoid
  // queuing a command that can never be sent.
  // Returns within GRACEFUL_QUIT_TIMEOUT_MS even if QUIT stalls on a half-open peer: ioredis
  // only settles a stalled QUIT when the socket closes, which can take the user's
  // disconnectTimeout, so the deadline forces the disconnect and does not wait for that.
  async function gracefulQuit(client) {
    if (client.status !== "ready") {
      if (client.status !== "end") {
        try {
          client.disconnect();
        } catch (e) {}
      }
      return;
    }
    let timedOut = false;
    const quitEvents = new EventEmitter();
    const quit = async function () {
      try {
        await client.quit();
      } catch (e) {
        // After the deadline the forced close below already ended the client. A second
        // disconnect() would start a disconnectTimeout timer on a closed socket that nothing
        // clears.
        if (!timedOut && client.status !== "end") {
          try {
            client.disconnect();
          } catch (_) {}
        }
      }
      quitEvents.emit("done");
    };
    // Not awaited: quit() reaches its first await before it can emit "done".
    quit();
    try {
      await once(quitEvents, "done", { signal: AbortSignal.timeout(GRACEFUL_QUIT_TIMEOUT_MS) });
    } catch (e) {
      if (e.name !== "AbortError") {
        throw e;
      }
      // disconnect() ends the socket politely and keeps a timer for up to disconnectTimeout.
      // QUIT already stalled, so the peer will not answer: destroy the socket now so that no
      // timer delays the Node-RED shutdown. Take the socket first; disconnect() releases it.
      timedOut = true;
      const streams =
        typeof client.nodes === "function" ? client.nodes().map((n) => n.stream) : [client.stream];
      try {
        if (client.status !== "end") {
          client.disconnect();
        }
      } catch (_) {}
      for (const stream of streams) {
        if (stream) {
          stream.destroy();
        }
      }
    }
  }

  // force=true skips QUIT and disconnects the socket immediately.
  // Use for blocking connections (BLPOP/XREADGROUP BLOCK 0): QUIT would be
  // queued behind the in-flight command and never sent, so the timeout would
  // fire anyway — an immediate disconnect is both faster and correct because
  // running=false is already set before this is called.
  async function disconnect(id, force) {
    if (usedConn[id] !== undefined) {
      usedConn[id]--;
    }
    if (connections[id] && usedConn[id] <= 0) {
      var client = connections[id];
      delete connections[id];
      delete usedConn[id];
      if (force) {
        if (client.status !== "end") {
          try {
            client.disconnect();
          } catch (e) {}
        }
        return;
      }
      await gracefulQuit(client);
    }
  }
};
