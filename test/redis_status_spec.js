"use strict";
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("assert");
const fs = require("fs");
const net = require("net");
const path = require("path");
const { EventEmitter, once, on } = require("node:events");
const helper = require("node-red-node-test-helper");
const redisNode = require("../redis.js");
const { hadStatus } = require("./helpers/wait");
const Redis = require("ioredis");
const {
  badRedisConfigNode,
  directRedis,
  redisConfigNode,
  redisOptions,
} = require("./helpers/deployment");

helper.init(require.resolve("node-red"));

// ── shared config that points at a real local Redis ────────────────────────
const GOOD_CONFIG = redisConfigNode("cfg-good", "GoodConn");

// Bad config: port where nothing listens, so the connection is refused immediately.
const BAD_CONFIG = badRedisConfigNode("cfg-bad", "BadConn");

// ── helpers ────────────────────────────────────────────────────────────────

// Waits for node.status() to be called with a matching fill/text, then calls done().
// Resolves the race where status may fire before OR after we attach the listener.
function onStatus(node, predicate, done) {
  let finished = false;
  const listener = function (call) {
    const s = call.args[0];
    if (!finished && s && predicate(s)) {
      finished = true;
      node.removeListener("call:status", listener);
      done();
    }
  };
  node.on("call:status", listener);
}

// Resolves when node.status() is called with a matching status (event with a deadline).
async function waitStatus(node, predicate) {
  const signal = AbortSignal.timeout(10000);
  if (hadStatus(node, predicate)) {
    return;
  }
  for await (const [call] of on(node, "call:status", { signal })) {
    if (call.args[0] && predicate(call.args[0])) {
      return;
    }
  }
}

function isGreen(s) {
  return s.fill === "green";
}
function isRed(s) {
  return s.fill === "red";
}

function redisUrlFromEnv() {
  const host = process.env.REDIS_HOST || "127.0.0.1";
  const port = process.env.REDIS_PORT || 6379;
  let auth = "";
  if (process.env.REDIS_USERNAME || process.env.REDIS_PASSWORD) {
    auth =
      encodeURIComponent(process.env.REDIS_USERNAME || "default") +
      ":" +
      encodeURIComponent(process.env.REDIS_PASSWORD || "") +
      "@";
  }
  return `redis://${auth}${host}:${port}`;
}

describe("node connection status", () => {
  beforeEach(function (t, done) {
    helper.startServer(done);
  });
  afterEach(function (t, done) {
    helper.unload().then(() => helper.stopServer(done));
  });

  describe("redis-config test connection endpoint", () => {
    const ENV_OPTIONS_NAME = "NODE_RED_REDIS_TEST_OPTIONS";
    const ENV_URL_NAME = "NODE_RED_REDIS_TEST_URL";
    const MISSING_ENV_NAME = "NODE_RED_REDIS_TEST_MISSING_OPTIONS";
    let originalEnvOptions;
    let originalEnvUrl;
    let originalMissingEnv;

    beforeEach(function () {
      originalEnvOptions = process.env[ENV_OPTIONS_NAME];
      originalEnvUrl = process.env[ENV_URL_NAME];
      originalMissingEnv = process.env[MISSING_ENV_NAME];
      process.env[ENV_OPTIONS_NAME] = GOOD_CONFIG.options;
      process.env[ENV_URL_NAME] = redisUrlFromEnv();
      delete process.env[MISSING_ENV_NAME];
    });

    afterEach(function () {
      if (originalEnvOptions === undefined) {
        delete process.env[ENV_OPTIONS_NAME];
      } else {
        process.env[ENV_OPTIONS_NAME] = originalEnvOptions;
      }
      if (originalEnvUrl === undefined) {
        delete process.env[ENV_URL_NAME];
      } else {
        process.env[ENV_URL_NAME] = originalEnvUrl;
      }
      if (originalMissingEnv === undefined) {
        delete process.env[MISSING_ENV_NAME];
      } else {
        process.env[MISSING_ENV_NAME] = originalMissingEnv;
      }
    });

    it(
      "connects, pings, and gracefully disconnects with current JSON options",
      { timeout: 5000 },
      async function () {
        let quitCalled = false;
        const originalQuit = Redis.prototype.quit;
        Redis.prototype.quit = async function () {
          quitCalled = true;
          return originalQuit.call(this);
        };
        try {
          await helper.load(redisNode, [GOOD_CONFIG]);
          const res = await helper
            .request()
            .post("/redis-config/test")
            .send({
              id: "cfg-good",
              cluster: false,
              optionsType: "json",
              options: GOOD_CONFIG.options,
            })
            .expect(200);

          assert.strictEqual(res.body.success, true);
          assert.strictEqual(res.body.response, "PONG");
          assert.match(res.body.message, /PING -> PONG/);
          assert.ok(Array.isArray(res.body.events), "event names with times should be returned");
          assert.ok(quitCalled, "temporary test client should disconnect with QUIT");
        } finally {
          Redis.prototype.quit = originalQuit;
        }
      }
    );

    it(
      "connects, pings, and gracefully disconnects with options read from an environment variable",
      { timeout: 5000 },
      async function () {
        await helper.load(redisNode, [GOOD_CONFIG]);
        const res = await helper
          .request()
          .post("/redis-config/test")
          .send({
            id: "cfg-good",
            cluster: false,
            optionsType: "env",
            options: ENV_OPTIONS_NAME,
          })
          .expect(200);

        assert.strictEqual(res.body.success, true);
        assert.strictEqual(res.body.response, "PONG");
        assert.match(res.body.message, /PING -> PONG/);
      }
    );

    it(
      "uses environment-variable options instead of the saved JSON config node during test connection",
      { timeout: 5000 },
      async function () {
        await helper.load(redisNode, [BAD_CONFIG]);
        const res = await helper
          .request()
          .post("/redis-config/test")
          .send({
            id: "cfg-bad",
            cluster: false,
            optionsType: "env",
            options: ENV_OPTIONS_NAME,
          })
          .expect(200);

        assert.strictEqual(res.body.success, true);
        assert.strictEqual(res.body.response, "PONG");
      }
    );

    it(
      "uses a cluster client when environment-variable options resolve to startup-node array",
      { timeout: 5000 },
      async function () {
        const envName = "NODE_RED_REDIS_TEST_CLUSTER_OPTIONS";
        const originalEnv = process.env[envName];
        const originalClusterDescriptor = Object.getOwnPropertyDescriptor(Redis, "Cluster");
        let clusterArgs;

        class FakeCluster {
          constructor(startupNodes, clientOptions) {
            clusterArgs = { startupNodes, clientOptions };
            this.status = "wait";
            this.listeners = {};
          }
          setMaxListeners() {}
          on(eventName, listener) {
            this.listeners[eventName] = this.listeners[eventName] || [];
            this.listeners[eventName].push(listener);
            return this;
          }
          removeListener(eventName, listener) {
            this.listeners[eventName] = (this.listeners[eventName] || []).filter(
              (item) => item !== listener
            );
            return this;
          }
          emit(eventName, value) {
            (this.listeners[eventName] || []).forEach((listener) => listener(value));
          }
          async connect() {
            this.status = "ready";
            this.emit("connect");
            this.emit("ready");
          }
          async ping() {
            return "PONG";
          }
          async quit() {
            this.status = "end";
            this.emit("end");
            return "OK";
          }
          disconnect() {
            this.status = "end";
            this.emit("end");
          }
        }

        process.env[envName] = JSON.stringify([
          {
            dnsLookupStrategy: "identity",
            host: "clustercfg.example.memorydb.local",
            port: 6379,
            username: "cluster-user",
            password: "cluster-pass",
          },
        ]);
        Object.defineProperty(Redis, "Cluster", {
          value: FakeCluster,
          configurable: true,
        });
        try {
          await helper.load(redisNode, [GOOD_CONFIG]);
          const res = await helper
            .request()
            .post("/redis-config/test")
            .send({
              id: "cfg-good",
              cluster: false,
              optionsType: "env",
              options: envName,
            })
            .expect(200);

          assert.strictEqual(res.body.success, true);
          assert.strictEqual(res.body.response, "PONG");
          assert.ok(clusterArgs, "test connection should construct Redis.Cluster");
          assert.deepStrictEqual(clusterArgs.startupNodes, [
            {
              host: "clustercfg.example.memorydb.local",
              port: 6379,
              username: "cluster-user",
              password: "cluster-pass",
            },
          ]);
          assert.strictEqual(clusterArgs.clientOptions.redisOptions.username, "cluster-user");
          assert.strictEqual(clusterArgs.clientOptions.redisOptions.password, "cluster-pass");
          assert.deepStrictEqual(clusterArgs.clientOptions.redisOptions.tls, {});
          assert.strictEqual(typeof clusterArgs.clientOptions.dnsLookup, "function");
        } finally {
          Object.defineProperty(Redis, "Cluster", originalClusterDescriptor);
          if (originalEnv === undefined) {
            delete process.env[envName];
          } else {
            process.env[envName] = originalEnv;
          }
        }
      }
    );

    it(
      "connects with a Redis URL read from an environment variable",
      { timeout: 5000 },
      async function () {
        await helper.load(redisNode, [GOOD_CONFIG]);
        const res = await helper
          .request()
          .post("/redis-config/test")
          .send({
            id: "cfg-good",
            cluster: false,
            optionsType: "env",
            options: ENV_URL_NAME,
          })
          .expect(200);

        assert.strictEqual(res.body.success, true);
        assert.strictEqual(res.body.response, "PONG");
      }
    );

    it(
      "returns a clear error when the selected environment variable is not set",
      { timeout: 5000 },
      async function () {
        await helper.load(redisNode, [GOOD_CONFIG]);
        const res = await helper
          .request()
          .post("/redis-config/test")
          .send({
            id: "cfg-good",
            cluster: false,
            optionsType: "env",
            options: MISSING_ENV_NAME,
          })
          .expect(400);

        assert.strictEqual(res.body.success, false);
        assert.match(
          res.body.message,
          new RegExp("Environment variable " + MISSING_ENV_NAME + " is not set")
        );
      }
    );

    it(
      "does not use console.log or console.error in redis.js runtime logging",
      { timeout: 5000 },
      function () {
        const source = fs.readFileSync(path.join(__dirname, "../redis.js"), "utf8");
        assert.doesNotMatch(source, /console\.(log|error)\s*\(/);
        assert.doesNotMatch(source, /RED\.log\.(info|error)\s*\(/);
      }
    );
  });

  // ── test-connection diagnostics: redaction (R8) and deadline (R11, P7) ──────
  describe("redis-config test connection diagnostics", () => {
    const SECRET = "SENTINEL-SECRET-7f3a";
    const ALLOWED_KEYS = [
      "success",
      "code",
      "message",
      "response",
      "roleVerified",
      "durationMs",
      "events",
    ];
    const MAX_RESPONSE_MS = 11000;
    const envNames = [];

    function setEnv(name, value) {
      envNames.push(name);
      process.env[name] = value;
    }

    afterEach(function () {
      while (envNames.length) {
        delete process.env[envNames.pop()];
      }
    });

    // A TCP server; `onConnection(socket)` decides how it misbehaves. Tracks open sockets and
    // announces each close on `events`, so tests wait for the event instead of a delay.
    async function listenTcp(onConnection) {
      const sockets = new Set();
      const events = new EventEmitter();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.resume();
        socket.on("error", () => {});
        socket.on("close", () => {
          sockets.delete(socket);
          events.emit("closed");
        });
        onConnection(socket);
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      return {
        port: server.address().port,
        sockets,
        events,
        async closeAll() {
          for (const socket of sockets) {
            socket.destroy();
          }
          server.close();
        },
      };
    }

    // Every peer socket must close on its own before the generous deadline.
    async function expectPeerSocketsClose(peer) {
      const signal = AbortSignal.timeout(30000);
      while (peer.sockets.size > 0) {
        await once(peer.events, "closed", { signal });
      }
    }

    function resp(value) {
      if (Array.isArray(value)) {
        return "*" + value.length + "\r\n" + value.map(resp).join("");
      }
      return "$" + String(value).length + "\r\n" + value + "\r\n";
    }

    // Answers like a sentinel that knows one master (and replica) at `host:port`.
    function fakeSentinel(host, port) {
      return listenTcp((socket) => {
        socket.on("data", (buf) => {
          const commands = buf.toString().match(/\*\d+\r\n(?:\$\d+\r\n[^\r]*\r\n)+/g) || [];
          for (const command of commands) {
            const words = command
              .split("\r\n")
              .slice(1)
              .filter((_, i) => i % 2 === 1)
              .map((w) => w.toLowerCase());
            if (words[0] === "hello") {
              socket.write("%1\r\n+server\r\n+sentinel\r\n");
            } else if (words[0] === "client") {
              socket.write("+OK\r\n");
            } else if (words[1] === "get-master-addr-by-name") {
              socket.write(resp([host, String(port)]));
            } else if (words[1] === "slaves" || words[1] === "replicas") {
              socket.write("*1\r\n" + resp(["ip", host, "port", String(port), "flags", "slave"]));
            } else {
              socket.write("*0\r\n");
            }
          }
        });
      });
    }

    async function postTest(body, status) {
      const started = Date.now();
      const res = await helper
        .request()
        .post("/redis-config/test")
        .send(Object.assign({ id: "cfg-good", cluster: false, optionsType: "json" }, body))
        .expect(status);
      const elapsed = Date.now() - started;
      assert.ok(elapsed < MAX_RESPONSE_MS, `response took ${elapsed}ms`);
      for (const key of Object.keys(res.body)) {
        assert.ok(ALLOWED_KEYS.includes(key), `unexpected response key ${key}`);
      }
      return res.body;
    }

    function captureErrors() {
      const texts = [];
      helper.getNode("cfg-good").on("call:error", (call) => texts.push(JSON.stringify(call.args)));
      return texts;
    }

    function assertNoSecret(body, logTexts) {
      assert.doesNotMatch(JSON.stringify(body), new RegExp(SECRET));
      assert.doesNotMatch(logTexts.join("\n"), new RegExp(SECRET));
    }

    it("returns only allowlisted fields for a closed port", { timeout: 15000 }, async function () {
      await helper.load(redisNode, [GOOD_CONFIG]);
      const logs = captureErrors();
      const body = await postTest({ options: BAD_CONFIG.options }, 500);
      assert.strictEqual(body.success, false);
      assert.strictEqual(body.code, "ECONNREFUSED");
      assert.strictEqual(body.message, "Connection test failed: Connection refused");
      assert.ok(Array.isArray(body.events) && body.events.length > 0);
      assert.match(logs.join("\n"), /ECONNREFUSED/);
      assert.match(logs.join("\n"), /options: inline JSON/);
    });

    it("keeps a secret in JSON env options out of the response and the log", async function () {
      const name = "NODE_RED_REDIS_T2_SECRET_JSON";
      setEnv(
        name,
        JSON.stringify(
          Object.assign(JSON.parse(BAD_CONFIG.options), { username: "app", password: SECRET })
        )
      );
      await helper.load(redisNode, [GOOD_CONFIG]);
      const logs = captureErrors();
      const body = await postTest({ optionsType: "env", options: name }, 500);
      assert.strictEqual(body.success, false);
      assertNoSecret(body, logs);
      assert.match(logs.join("\n"), new RegExp("\\[env:" + name + "\\]"));
    });

    it("keeps a secret in a URI env value out of the response and the log", async function () {
      const name = "NODE_RED_REDIS_T2_SECRET_URI";
      const bad = JSON.parse(BAD_CONFIG.options);
      setEnv(name, `redis://app:${SECRET}@${bad.host}:${bad.port}`);
      await helper.load(redisNode, [GOOD_CONFIG]);
      const logs = captureErrors();
      const body = await postTest({ optionsType: "env", options: name }, 500);
      assert.strictEqual(body.success, false);
      assertNoSecret(body, logs);
    });

    it("keeps a secret in a server error reply out of the response and the log", async function () {
      const server = await listenTcp((socket) => {
        socket.on("data", () => socket.write(`-ERR ${SECRET} boom\r\n`));
      });
      try {
        await helper.load(redisNode, [GOOD_CONFIG]);
        const logs = captureErrors();
        const body = await postTest(
          {
            options: JSON.stringify({
              host: "127.0.0.1",
              port: server.port,
              enableReadyCheck: false,
            }),
          },
          500
        );
        assert.strictEqual(body.success, false);
        assertNoSecret(body, logs);
      } finally {
        await server.closeAll();
      }
    });

    it("keeps a secret out of invalid JSON and bad env name errors", async function () {
      await helper.load(redisNode, [GOOD_CONFIG]);
      const logs = captureErrors();
      const invalid = await postTest({ options: `{"password":"${SECRET}"` }, 400);
      assert.strictEqual(invalid.message, "Connection test failed: Invalid Redis connection JSON");
      const badName = await postTest(
        { optionsType: "env", options: `redis://app:${SECRET}@127.0.0.1:6379` },
        400
      );
      assert.match(badName.message, /name is not valid/);
      assertNoSecret([invalid, badName], logs);
    });

    // The four stalled topologies run at the same time: each needs the full 5 s connect cap.
    it("answers within the deadline for every stalled peer", { timeout: 40000 }, async function () {
      const plain = await listenTcp(() => {});
      const sentinelPeer = await listenTcp(() => {});
      const primary = await listenTcp(() => {});
      const sentinel = await fakeSentinel("127.0.0.1", primary.port);
      const seed = await listenTcp(() => {});
      const cases = [
        {
          name: "a peer that accepts and never replies",
          peer: plain,
          body: {
            options: JSON.stringify({
              host: "127.0.0.1",
              port: plain.port,
              connectTimeout: 600000,
              commandTimeout: 600000,
              disconnectTimeout: 600000,
            }),
          },
        },
        {
          name: "a stalled sentinel",
          peer: sentinelPeer,
          body: {
            options: JSON.stringify({
              sentinels: [{ host: "127.0.0.1", port: sentinelPeer.port }],
              name: "mymaster",
              sentinelCommandTimeout: 600000,
              connectTimeout: 600000,
            }),
          },
        },
        {
          name: "a stalled discovered primary",
          peer: primary,
          body: {
            options: JSON.stringify({
              sentinels: [{ host: "127.0.0.1", port: sentinel.port }],
              name: "mymaster",
              commandTimeout: 600000,
              connectTimeout: 600000,
            }),
          },
        },
        {
          name: "a stalled cluster seed",
          peer: seed,
          body: {
            cluster: true,
            options: JSON.stringify([
              {
                host: "127.0.0.1",
                port: seed.port,
                connectTimeout: 600000,
                commandTimeout: 600000,
              },
            ]),
          },
        },
      ];
      try {
        await helper.load(redisNode, [GOOD_CONFIG]);
        // A1 parallel pattern: each case runs without await and emits its result.
        const results = new EventEmitter();
        const run = async (c) => {
          try {
            const body = await postTest(c.body, 500);
            assert.strictEqual(body.success, false, c.name);
            await expectPeerSocketsClose(c.peer);
            results.emit("result", { name: c.name, ok: true });
          } catch (err) {
            results.emit("result", { name: c.name, ok: false, err });
          }
        };
        const signal = AbortSignal.timeout(35000);
        const pending = new Set(cases.map((c) => c.name));
        const iterator = on(results, "result", { signal });
        cases.forEach(run);
        for await (const [r] of iterator) {
          if (!r.ok) {
            throw r.err;
          }
          pending.delete(r.name);
          if (pending.size === 0) {
            break;
          }
        }
      } finally {
        for (const peer of [plain, sentinelPeer, primary, sentinel, seed]) {
          await peer.closeAll();
        }
      }
    });

    describe("sentinel role verification", () => {
      const ROLE_USER = "t2conn-role-user";
      let admin;

      beforeEach(function () {
        admin = directRedis();
      });
      afterEach(async function () {
        try {
          await admin.acl("DELUSER", ROLE_USER);
        } catch (_) {}
        admin.disconnect();
      });

      function sentinelOptionsFor(sentinel, extra) {
        const base = redisOptions();
        return JSON.stringify(
          Object.assign(
            {
              sentinels: [{ host: "127.0.0.1", port: sentinel.port }],
              name: "mymaster",
              username: base.username,
              password: base.password,
            },
            extra
          )
        );
      }

      async function withSentinel(run) {
        const base = redisOptions();
        const sentinel = await fakeSentinel(base.host, base.port);
        try {
          await helper.load(redisNode, [GOOD_CONFIG]);
          await run(sentinel);
        } finally {
          await sentinel.closeAll();
        }
      }

      it("verifies a primary with ROLE", { timeout: 15000 }, async function () {
        await withSentinel(async (sentinel) => {
          const body = await postTest({ options: sentinelOptionsFor(sentinel) }, 200);
          assert.strictEqual(body.success, true);
          assert.strictEqual(body.roleVerified, true);
          assert.strictEqual(body.response, "PONG");
        });
      });

      it("fails on a role mismatch when the ready check is off", async function () {
        await withSentinel(async (sentinel) => {
          const body = await postTest(
            { options: sentinelOptionsFor(sentinel, { role: "slave", enableReadyCheck: false }) },
            500
          );
          assert.strictEqual(body.success, false);
          assert.strictEqual(body.code, "ROLE_MISMATCH");
        });
      });

      it("fails on a role mismatch when INFO is denied", async function () {
        await admin.acl("SETUSER", ROLE_USER, "on", ">t2pass", "~*", "+@all", "-info");
        await withSentinel(async (sentinel) => {
          const body = await postTest(
            {
              options: sentinelOptionsFor(sentinel, {
                role: "slave",
                username: ROLE_USER,
                password: "t2pass",
              }),
            },
            500
          );
          assert.strictEqual(body.success, false);
          assert.strictEqual(body.code, "ROLE_MISMATCH");
        });
      });

      it("reports roleVerified false when ROLE is denied", async function () {
        await admin.acl("SETUSER", ROLE_USER, "on", ">t2pass", "~*", "+@all", "-role");
        await withSentinel(async (sentinel) => {
          const body = await postTest(
            { options: sentinelOptionsFor(sentinel, { username: ROLE_USER, password: "t2pass" }) },
            200
          );
          assert.strictEqual(body.success, true);
          assert.strictEqual(body.roleVerified, false);
        });
      });
    });
  });

  // ── option compatibility rule (P2c) ─────────────────────────────────────

  describe("maintNotifications compatibility", () => {
    async function clientFor(extra) {
      const config = redisConfigNode("cfg-maint", "Maint", extra);
      await helper.load(redisNode, [
        config,
        {
          id: "inst",
          type: "redis-instance",
          server: "cfg-maint",
          location: "global",
          topic: "maint.client",
          wires: [],
        },
      ]);
      return helper.getNode("inst").context().global.get("maint.client");
    }

    it("disables maintNotifications when enableOfflineQueue is false", async function () {
      const client = await clientFor({ enableOfflineQueue: false });
      assert.strictEqual(client.options.maintNotifications, "disabled");
    });

    it("lets an explicit maintNotifications value win", async function () {
      const client = await clientFor({ enableOfflineQueue: false, maintNotifications: "auto" });
      assert.strictEqual(client.options.maintNotifications, "auto");
    });

    it("leaves maintNotifications alone with the default offline queue", async function () {
      const client = await clientFor({});
      assert.notStrictEqual(client.options.maintNotifications, "disabled");
    });
  });

  // ── bounded close with a half-open peer (S10) ──────────────────────────

  describe("bounded close", () => {
    it(
      "closes within the graceful timeout when QUIT stalls and disconnectTimeout is large",
      { timeout: 40000 },
      async function () {
        // A proxy to the real Redis that stops forwarding when told to: QUIT is never sent
        // and never answered, and the proxy never closes its side.
        const target = redisOptions();
        let stalled = false;
        const proxySockets = [];
        const proxy = net.createServer((client) => {
          const upstream = net.connect(target.port, target.host);
          proxySockets.push(client, upstream);
          client.on("error", () => {});
          upstream.on("error", () => {});
          client.on("data", (buf) => {
            if (!stalled) {
              upstream.write(buf);
            }
          });
          upstream.on("data", (buf) => {
            if (!stalled) {
              client.write(buf);
            }
          });
        });
        proxy.listen(0, "127.0.0.1");
        await once(proxy, "listening");
        try {
          const config = redisConfigNode("cfg-proxy", "Proxy", {
            host: "127.0.0.1",
            port: proxy.address().port,
            disconnectTimeout: 30000,
          });
          await helper.load(redisNode, [
            config,
            {
              id: "n1",
              type: "redis-out",
              server: "cfg-proxy",
              command: "rpush",
              topic: "shutdown:halfopen",
              obj: false,
              wires: [],
            },
          ]);
          await waitStatus(helper.getNode("n1"), isGreen);
          stalled = true;
          const started = Date.now();
          await helper.unload();
          const elapsed = Date.now() - started;
          assert.ok(elapsed < 4000, `close should be bounded near 2 s, took ${elapsed}ms`);
        } finally {
          for (const socket of proxySockets) {
            socket.destroy();
          }
          proxy.close();
        }
      }
    );
  });

  // ── redis-in ────────────────────────────────────────────────────────────

  describe("redis-in", () => {
    it(
      "blpop — shows green connected when Redis is reachable",
      { timeout: 5000 },
      function (t, done) {
        const flow = [
          GOOD_CONFIG,
          {
            id: "n1",
            type: "redis-in",
            server: "cfg-good",
            command: "blpop",
            topic: "status:blpop",
            obj: false,
            timeout: 1,
            groupname: "",
            consumername: "",
            wires: [],
          },
        ];
        helper.load(redisNode, flow, function () {
          onStatus(helper.getNode("n1"), isGreen, done);
        });
      }
    );

    it(
      "subscribe — shows green connected when Redis is reachable",
      { timeout: 5000 },
      function (t, done) {
        const flow = [
          GOOD_CONFIG,
          {
            id: "n1",
            type: "redis-in",
            server: "cfg-good",
            command: "subscribe",
            topic: "status:sub",
            obj: false,
            timeout: 0,
            groupname: "",
            consumername: "",
            wires: [],
          },
        ];
        helper.load(redisNode, flow, function () {
          onStatus(helper.getNode("n1"), isGreen, done);
        });
      }
    );

    it(
      "psubscribe — shows green connected when Redis is reachable",
      { timeout: 5000 },
      function (t, done) {
        const flow = [
          GOOD_CONFIG,
          {
            id: "n1",
            type: "redis-in",
            server: "cfg-good",
            command: "psubscribe",
            topic: "status:psub:*",
            obj: false,
            timeout: 0,
            groupname: "",
            consumername: "",
            wires: [],
          },
        ];
        helper.load(redisNode, flow, function () {
          onStatus(helper.getNode("n1"), isGreen, done);
        });
      }
    );

    it(
      "blpop — shows red/error status when Redis is unreachable",
      { timeout: 5000 },
      function (t, done) {
        const flow = [
          BAD_CONFIG,
          {
            id: "n1",
            type: "redis-in",
            server: "cfg-bad",
            command: "blpop",
            topic: "status:bad:blpop",
            obj: false,
            timeout: 1,
            groupname: "",
            consumername: "",
            wires: [],
          },
        ];
        helper.load(redisNode, flow, function () {
          onStatus(helper.getNode("n1"), isRed, done);
        });
      }
    );
  });

  // ── redis-out ───────────────────────────────────────────────────────────

  describe("redis-out", () => {
    it("shows green connected when Redis is reachable", { timeout: 5000 }, function (t, done) {
      const flow = [
        GOOD_CONFIG,
        {
          id: "n1",
          type: "redis-out",
          server: "cfg-good",
          command: "rpush",
          topic: "status:out",
          obj: false,
          wires: [],
        },
      ];
      helper.load(redisNode, flow, function () {
        onStatus(helper.getNode("n1"), isGreen, done);
      });
    });

    it("shows red/error status when Redis is unreachable", { timeout: 5000 }, function (t, done) {
      const flow = [
        BAD_CONFIG,
        {
          id: "n1",
          type: "redis-out",
          server: "cfg-bad",
          command: "rpush",
          topic: "status:out:bad",
          obj: false,
          wires: [],
        },
      ];
      helper.load(redisNode, flow, function () {
        onStatus(helper.getNode("n1"), isRed, done);
      });
    });
  });

  // ── redis-command ───────────────────────────────────────────────────────

  describe("redis-command", () => {
    it("shows green connected when Redis is reachable", { timeout: 5000 }, function (t, done) {
      const flow = [
        GOOD_CONFIG,
        {
          id: "n1",
          type: "redis-command",
          server: "cfg-good",
          command: "GET",
          topic: "",
          params: "[]",
          block: false,
          wires: [],
        },
      ];
      helper.load(redisNode, flow, function () {
        onStatus(helper.getNode("n1"), isGreen, done);
      });
    });

    it("shows red/error status when Redis is unreachable", { timeout: 5000 }, function (t, done) {
      const flow = [
        BAD_CONFIG,
        {
          id: "n1",
          type: "redis-command",
          server: "cfg-bad",
          command: "GET",
          topic: "",
          params: "[]",
          block: false,
          wires: [],
        },
      ];
      helper.load(redisNode, flow, function () {
        onStatus(helper.getNode("n1"), isRed, done);
      });
    });
  });

  // ── redis-lua-script ────────────────────────────────────────────────────

  describe("redis-lua-script", () => {
    it(
      "(non-stored) shows green connected when Redis is reachable",
      { timeout: 5000 },
      function (t, done) {
        const flow = [
          GOOD_CONFIG,
          {
            id: "n1",
            type: "redis-lua-script",
            server: "cfg-good",
            func: "return 1",
            keyval: 0,
            stored: false,
            block: false,
            wires: [],
          },
        ];
        helper.load(redisNode, flow, function () {
          onStatus(helper.getNode("n1"), isGreen, done);
        });
      }
    );

    it(
      "(stored) shows green 'script loaded' when Redis is reachable",
      { timeout: 5000 },
      function (t, done) {
        const flow = [
          GOOD_CONFIG,
          {
            id: "n1",
            type: "redis-lua-script",
            server: "cfg-good",
            func: "return 1",
            keyval: 0,
            stored: true,
            block: false,
            wires: [],
          },
        ];
        helper.load(redisNode, flow, function () {
          onStatus(
            helper.getNode("n1"),
            function (s) {
              return s.fill === "green" && s.text === "script loaded";
            },
            done
          );
        });
      }
    );

    it(
      "(non-stored) shows red/error status when Redis is unreachable",
      { timeout: 5000 },
      function (t, done) {
        const flow = [
          BAD_CONFIG,
          {
            id: "n1",
            type: "redis-lua-script",
            server: "cfg-bad",
            func: "return 1",
            keyval: 0,
            stored: false,
            block: false,
            wires: [],
          },
        ];
        helper.load(redisNode, flow, function () {
          onStatus(helper.getNode("n1"), isRed, done);
        });
      }
    );
  });

  // ── redis-instance ──────────────────────────────────────────────────────

  describe("redis-instance", () => {
    it("shows green connected when Redis is reachable", { timeout: 5000 }, function (t, done) {
      const flow = [
        GOOD_CONFIG,
        {
          id: "n1",
          type: "redis-instance",
          server: "cfg-good",
          topic: "myClient",
          location: "global",
          wires: [],
        },
      ];
      helper.load(redisNode, flow, function () {
        onStatus(helper.getNode("n1"), isGreen, done);
      });
    });

    it("shows red/error status when Redis is unreachable", { timeout: 5000 }, function (t, done) {
      const flow = [
        BAD_CONFIG,
        {
          id: "n1",
          type: "redis-instance",
          server: "cfg-bad",
          topic: "myClient",
          location: "global",
          wires: [],
        },
      ];
      helper.load(redisNode, flow, function () {
        onStatus(helper.getNode("n1"), isRed, done);
      });
    });
  });

  // ── close clears status ─────────────────────────────────────────────────

  describe("on node close", () => {
    it("redis-in clears status to empty on close", { timeout: 5000 }, function (t, done) {
      const flow = [
        GOOD_CONFIG,
        {
          id: "n1",
          type: "redis-in",
          server: "cfg-good",
          command: "blpop",
          topic: "status:close",
          obj: false,
          timeout: 1,
          groupname: "",
          consumername: "",
          wires: [],
        },
      ];
      helper.load(redisNode, flow, function () {
        const n = helper.getNode("n1");
        onStatus(n, isGreen, function () {
          let sawEmpty = false;
          // helper.unload() calls sandbox.restore() before stopFlows(),
          // which removes the call:status proxy. Override the instance
          // method directly so we still intercept the close-handler call.
          const orig = n.status.bind(n);
          n.status = function (s) {
            if (s && Object.keys(s).length === 0) {
              sawEmpty = true;
            }
            return orig(s);
          };
          helper.unload().then(function () {
            if (sawEmpty) {
              done();
            } else {
              done(new Error("status({}) was not called on close"));
            }
          });
        });
      });
    });
  });

  // ── graceful shutdown ───────────────────────────────────────────────────

  describe("graceful shutdown", () => {
    // Spy on Redis.prototype.quit by wrapping it. Since ioredis is cached by
    // Node.js module system, the same prototype is used by redis.js — so this
    // spy is visible inside the node without any module re-loading tricks.
    let originalQuit;
    let quitCalled;

    beforeEach(function () {
      quitCalled = false;
      originalQuit = Redis.prototype.quit;
      Redis.prototype.quit = async function () {
        quitCalled = true;
        return originalQuit.call(this);
      };
    });

    afterEach(function () {
      Redis.prototype.quit = originalQuit;
    });

    it("redis-out calls quit() on shutdown", { timeout: 5000 }, function (t, done) {
      const flow = [
        GOOD_CONFIG,
        {
          id: "n1",
          type: "redis-out",
          server: "cfg-good",
          command: "rpush",
          topic: "shutdown:out",
          obj: false,
          wires: [],
        },
      ];
      helper.load(redisNode, flow, function () {
        onStatus(helper.getNode("n1"), isGreen, function () {
          helper.unload().then(function () {
            if (quitCalled) {
              done();
            } else {
              done(new Error("quit() was not called on shutdown"));
            }
          });
        });
      });
    });

    it("redis-command calls quit() on shutdown", { timeout: 5000 }, function (t, done) {
      const flow = [
        GOOD_CONFIG,
        {
          id: "n1",
          type: "redis-command",
          server: "cfg-good",
          command: "GET",
          topic: "",
          params: "[]",
          block: false,
          wires: [],
        },
      ];
      helper.load(redisNode, flow, function () {
        onStatus(helper.getNode("n1"), isGreen, function () {
          helper.unload().then(function () {
            if (quitCalled) {
              done();
            } else {
              done(new Error("quit() was not called on shutdown"));
            }
          });
        });
      });
    });

    it(
      "redis-in (blpop) skips quit() and disconnects immediately on shutdown",
      { timeout: 5000 },
      function (t, done) {
        // BLPOP/XREADGROUP BLOCK 0 queue QUIT behind the in-flight blocking
        // command — QUIT would never be sent, so we force-disconnect instead.
        const flow = [
          GOOD_CONFIG,
          {
            id: "n1",
            type: "redis-in",
            server: "cfg-good",
            command: "blpop",
            topic: "shutdown:in",
            obj: false,
            timeout: 1,
            groupname: "",
            consumername: "",
            wires: [],
          },
        ];
        helper.load(redisNode, flow, function () {
          onStatus(helper.getNode("n1"), isGreen, function () {
            helper.unload().then(function () {
              if (!quitCalled) {
                done();
              } else {
                done(new Error("quit() should NOT be called for blocking redis-in nodes"));
              }
            });
          });
        });
      }
    );

    it("redis-lua-script calls quit() on shutdown", { timeout: 5000 }, function (t, done) {
      const flow = [
        GOOD_CONFIG,
        {
          id: "n1",
          type: "redis-lua-script",
          server: "cfg-good",
          func: "return 1",
          keyval: 0,
          stored: false,
          block: false,
          wires: [],
        },
      ];
      helper.load(redisNode, flow, function () {
        onStatus(helper.getNode("n1"), isGreen, function () {
          helper.unload().then(function () {
            if (quitCalled) {
              done();
            } else {
              done(new Error("quit() was not called on shutdown"));
            }
          });
        });
      });
    });
  });

  // ── gracefulQuit fallbacks ─────────────────────────────────────────────
  // gracefulQuit defends against a QUIT that never completes. Both fallbacks are driven
  // here by patching the shared ioredis prototype, the same technique the graceful
  // shutdown block above uses.
  describe("graceful shutdown fallbacks", () => {
    let originalQuit;
    let originalDisconnect;
    let disconnectCalled;
    let pendingQuitReject;

    const OUT_FLOW = [
      GOOD_CONFIG,
      {
        id: "n1",
        type: "redis-out",
        server: "cfg-good",
        command: "rpush",
        topic: "shutdown:fallback",
        obj: false,
        wires: [],
      },
    ];

    beforeEach(function () {
      disconnectCalled = false;
      pendingQuitReject = null;
      originalQuit = Redis.prototype.quit;
      originalDisconnect = Redis.prototype.disconnect;
      // A real ioredis disconnect() settles an in-flight QUIT; emulate that so the
      // forced-disconnect path can actually unblock the awaited quit().
      Redis.prototype.disconnect = function (...args) {
        disconnectCalled = true;
        if (pendingQuitReject) {
          const reject = pendingQuitReject;
          pendingQuitReject = null;
          reject(new Error("Connection is closed."));
        }
        return originalDisconnect.apply(this, args);
      };
    });

    afterEach(function () {
      Redis.prototype.quit = originalQuit;
      Redis.prototype.disconnect = originalDisconnect;
    });

    it(
      "forces a disconnect when quit() stalls past the graceful timeout",
      { timeout: 15000 },
      async function () {
        Redis.prototype.quit = function () {
          return new Promise(function (_resolve, reject) {
            pendingQuitReject = reject;
          });
        };

        await helper.load(redisNode, OUT_FLOW);
        await new Promise((resolve) => onStatus(helper.getNode("n1"), isGreen, resolve));

        const started = Date.now();
        await helper.unload();
        const elapsed = Date.now() - started;

        assert.ok(disconnectCalled, "a stalled quit() must be followed by a forced disconnect");
        assert.ok(
          elapsed >= 1900,
          `shutdown should wait for the graceful timeout before forcing, waited ${elapsed}ms`
        );
      }
    );

    it("falls back to disconnect() when quit() rejects", { timeout: 15000 }, async function () {
      Redis.prototype.quit = function () {
        return Promise.reject(new Error("QUIT refused"));
      };

      await helper.load(redisNode, OUT_FLOW);
      await new Promise((resolve) => onStatus(helper.getNode("n1"), isGreen, resolve));

      const started = Date.now();
      await helper.unload();
      const elapsed = Date.now() - started;

      assert.ok(disconnectCalled, "a rejected quit() must fall back to a forced disconnect");
      assert.ok(
        elapsed < 1900,
        `a rejected quit() should not wait for the graceful timeout, waited ${elapsed}ms`
      );
    });
  });

  // ── missing/invalid redis-config ───────────────────────────────────────
  // Historically, a dangling or unusable `server` reference made getConn()
  // return `undefined`, and the caller (e.g. attachStatusListeners) then
  // dereferenced it — a generic, confusing TypeError. getConn() now throws a
  // clear error itself so no caller ever attaches listeners to an undefined
  // client. Node-RED still disables the node (a constructor throw is a
  // per-node failure, not a process crash) — only the failure message
  // changes from a raw TypeError to something actionable.
  describe("missing or invalid redis-config", () => {
    it(
      "logs a clear error (not a generic TypeError) when a node's Server field references a nonexistent config node",
      { timeout: 5000 },
      async function () {
        const flow = [
          {
            id: "n1",
            type: "redis-out",
            server: "nonexistent-config",
            command: "rpush",
            topic: "missing-config:key",
            obj: false,
            wires: [],
          },
        ];
        await helper.load(redisNode, flow);
        const logSpy = helper.log();
        await new Promise((resolve) => setImmediate(resolve));

        assert.strictEqual(helper.getNode("n1"), null, "node should not be constructed");
        const entry = logSpy
          .getCalls()
          .map((c) => c.args[0])
          .find((e) => e.id === "n1");
        assert.ok(entry, "runtime should log a failure for node n1");
        assert.doesNotMatch(
          String(entry.msg && entry.msg.message),
          /Cannot read propert/,
          "failure message should not be a raw TypeError"
        );
        assert.match(String(entry.msg && entry.msg.message), /redis-config/i);
      }
    );

    it(
      "logs a clear error (not a generic TypeError) when the referenced redis-config has no usable options",
      { timeout: 5000 },
      async function () {
        const flow = [
          {
            id: "cfg-bad-opts",
            type: "redis-config",
            name: "BadOpts",
            options: "{not valid json",
            optionsType: "json",
            cluster: false,
          },
          {
            id: "n1",
            type: "redis-out",
            server: "cfg-bad-opts",
            command: "rpush",
            topic: "missing-config:key2",
            obj: false,
            wires: [],
          },
        ];
        await helper.load(redisNode, flow);
        const logSpy = helper.log();
        await new Promise((resolve) => setImmediate(resolve));

        assert.strictEqual(helper.getNode("n1"), null, "node should not be constructed");
        const entry = logSpy
          .getCalls()
          .map((c) => c.args[0])
          .find((e) => e.id === "n1");
        assert.ok(entry, "runtime should log a failure for node n1");
        assert.doesNotMatch(
          String(entry.msg && entry.msg.message),
          /Cannot read propert|setMaxListeners/,
          "failure message should not be a raw TypeError"
        );
        assert.match(String(entry.msg && entry.msg.message), /redis-config|options/i);
      }
    );
  });
});
