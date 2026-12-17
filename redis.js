const path = require("node:path");
const { setTimeout: timerSleep } = require("node:timers/promises"); // async-style: retry backoff, interruptible by AbortSignal
const { EventEmitter, on, once } = require("node:events");
const { createConnections, isClusterConnection } = require("./lib/connections");
const { registerDiagnostics } = require("./lib/diagnostics");
const {
  dispatchCommandName,
  evaluateConnectionOptions,
  mergeSecrets,
  parseSecrets,
  toPairs,
  xaddFields,
} = require("./lib/args");

module.exports = function (RED) {
  "use strict";
  const { attachStatusListeners, disconnect, getConn } = createConnections();

  const BLOCKING_RETRY_BASE_MS = 250;
  const BLOCKING_RETRY_CAP_MS = 5000;
  // Deadline for one wait on a Lua FUNCTION LOAD; the node's close aborts it earlier.
  const LUA_LOAD_TIMEOUT_MS = 10_000;

  // Equal-jitter capped exponential backoff for supervised blocking-input loops.
  // Never returns 0, so an immediately-rejecting command cannot become a busy loop.
  function blockingBackoffDelay(attempt) {
    const ceil = Math.min(BLOCKING_RETRY_CAP_MS, BLOCKING_RETRY_BASE_MS * Math.pow(2, attempt));
    const half = ceil / 2;
    return Math.floor(half + Math.random() * half);
  }

  // Interruptible backoff sleep: the node's close handler aborts the signal, which rejects
  // with an AbortError that the retry loops catch.
  async function blockingSleep(ms, signal) {
    await timerSleep(ms, undefined, { signal });
  }

  function RedisConfig(n) {
    RED.nodes.createNode(this, n);
    this.name = n.name;
    this.cluster = isClusterConnection(undefined, n.cluster);
    this.optionsType = n.optionsType || "json";
    try {
      this.options = evaluateConnectionOptions(
        n.options,
        this.optionsType,
        this,
        RED.util.getSetting
      );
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

  registerDiagnostics(RED);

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
    this.drain = n.drain === "batch" ? "batch" : "single"; // flows saved before 4.0.0 have none
    // Empty means the default 100. Only a number or a string of digits can be valid.
    this.batchsize =
      n.batchsize == null || n.batchsize === ""
        ? 100
        : typeof n.batchsize === "number" ||
            (typeof n.batchsize === "string" && /^\d+$/.test(n.batchsize))
          ? Number(n.batchsize)
          : NaN;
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

    const popFollowUp = { blpop: "lpop", brpop: "rpop", bzpopmin: "zpopmin", bzpopmax: "zpopmax" }[
      node.command
    ];
    const batch = popFollowUp !== undefined && node.drain === "batch";
    if (
      batch &&
      !(Number.isInteger(node.batchsize) && node.batchsize >= 2 && node.batchsize <= 1000)
    ) {
      node.error(
        "redis-in " +
          node.command +
          ": Batch size must be a whole number from 2 to 1000 (got " +
          JSON.stringify(n.batchsize) +
          ")."
      );
      node.status({ fill: "red", shape: "ring", text: "invalid batch size" });
      return;
    }

    let client = getConn(this.server, n.id);
    let running = true;
    const retry = new AbortController();

    // The last failure was the batch follow-up pop. Only a working follow-up clears it, and
    // "connected" stays hidden while it is set.
    let followUpFailed = false;
    let removeListeners = attachStatusListeners(node, client, () =>
      node.status(
        followUpFailed
          ? { fill: "yellow", shape: "ring", text: "retrying" }
          : { fill: "green", shape: "dot", text: "connected" }
      )
    );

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
      // data: [key, value] or, for bzpopmin/bzpopmax, [key, member, score]
      const deliver = (data) => {
        if (!running) return;
        let payload = null;
        const topic = data[0] || node.topic;
        try {
          if (node.command === "bzpopmin" || node.command === "bzpopmax") {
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
          node.send({ topic: topic, payload: payload });
        }
      };
      (async () => {
        let attempt = 0;
        while (running) {
          let failing = node.command;
          try {
            const data = await client[node.command](node.topic, blockTimeout);
            if (!running) return;
            if (data !== null && data.length >= 2) {
              deliver(data);
              if (batch) {
                // One non-blocking call takes the backlog. The node blocks on one key only,
                // so use node.topic: data[0] has the keyPrefix already and ioredis would add
                // it again. Replies with a count:
                // - LPOP/RPOP: an array of values, or null for an empty list
                // - ZPOPMIN/ZPOPMAX: flat [member, score, ...] (legacy mapping) or nested
                //   [[member, score], ...] (replyMapping "resp3"), [] when empty
                failing = node.command + " follow-up " + popFollowUp.toUpperCase();
                const more = await client[popFollowUp](node.topic, node.batchsize - 1);
                if (!running) return;
                const sorted = popFollowUp.startsWith("z");
                const items = Array.isArray(more) ? more : [];
                if (sorted && !Array.isArray(items[0])) {
                  // flat to pairs
                  for (let i = 0; i < items.length; i += 2) {
                    deliver([data[0], items[i], items[i + 1]]);
                  }
                } else {
                  for (const item of items) {
                    deliver(sorted ? [data[0], item[0], item[1]] : [data[0], item]);
                  }
                }
              }
            }
            if (batch && data !== null) {
              followUpFailed = false; // the follow-up worked
            }
            // An idle timeout (empty reply) proves nothing while the follow-up still fails.
            if (!followUpFailed) {
              if (attempt > 0) {
                node.status({ fill: "green", shape: "dot", text: "connected" });
              }
              attempt = 0;
            }
          } catch (e) {
            if (!running) break;
            followUpFailed ||= failing !== node.command;
            attempt += 1;
            node.warn("redis-in " + failing + " error, retrying: " + e.message);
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
    // Set first in the close handler: a late Redis reply of a closed node reaches no wire, Catch or
    // Complete node, so the input handler returns without send() or done().
    let closed = false;

    node.on("close", async function (done) {
      closed = true;
      removeListeners();
      node.status({});
      await disconnect(id);
      client = null;
      done();
    });

    node.on("input", async function (msg, send, done) {
      // An input that was already routed when close started: no command, no send and no done(),
      // because done() would still trigger a Catch or Complete node.
      if (closed) return;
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
            await client.xadd(topic, "*", ...xaddFields(msg.payload));
          } else if (node.command === "zadd") {
            const p = msg.payload;
            if (
              p &&
              typeof p === "object" &&
              !Array.isArray(p) &&
              "score" in p &&
              p.member !== undefined
            ) {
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
          if (closed) return; // no done(): it would still trigger a Complete node
          done();
        } catch (err) {
          if (closed) return;
          done(err);
        }
      }
    });
  }
  RED.nodes.registerType("redis-out", RedisOut);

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
    // Set first in the close handler: a late Redis reply of a closed node reaches no wire, Catch or
    // Complete node, so the input handler returns without send() or done().
    let closed = false;

    node.on("close", async function (done) {
      closed = true;
      removeListeners();
      node.status({});
      await disconnect(id, node.block);
      client = null;
      done();
    });

    node.on("input", async function (msg, send, done) {
      // An input that was already routed when close started: no command, no send and no done(),
      // because done() would still trigger a Catch or Complete node.
      if (closed) return;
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
        if (closed) return; // no done(): it would still trigger a Complete node

        msg.payload = res;
        send(msg);
        done();
      } catch (err) {
        if (closed) return;
        done(err);
      }
    });
  }
  RED.nodes.registerType("redis-command", RedisCmd);

  // The exact cache-miss replies of Redis and Valkey. A user script or function can return
  // an error that starts with the same text: only an exact match starts recovery, which
  // runs the call again.
  const SCRIPT_MISSING = new Set([
    "NOSCRIPT No matching script. Please use EVAL.", // Redis
    "NOSCRIPT No matching script.", // Valkey
  ]);
  const FUNCTION_MISSING = "ERR Function not found";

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
    const closing = new AbortController();
    const loadSignal = () =>
      AbortSignal.any([AbortSignal.timeout(LUA_LOAD_TIMEOUT_MS), closing.signal]);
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
      const iterator = on(results, "result", { signal: loadSignal() });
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
      const [r] = await once(loadEvents, "loaded", { signal: loadSignal() });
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
      closing.abort();
      removeListeners();
      node.status({});
      await disconnect(id);
      client = null;
      done();
    });

    node.on("input", async function (msg, send, done) {
      // An input that was already routed when close started: no command, no send and no done(),
      // because done() would still trigger a Catch or Complete node.
      if (closed) return;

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
            if (!closed && err?.message === FUNCTION_MISSING) {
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
            if (!closed && SCRIPT_MISSING.has(err?.message)) {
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
        if (closed) return; // no done(): it would still trigger a Complete node

        msg.payload = res;
        send(msg);
        done();
      } catch (err) {
        if (closed) return;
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
};
