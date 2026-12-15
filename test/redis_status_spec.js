"use strict";
// Node status, close behavior and the redis-config test-connection route, observed through the
// real Node-RED harness (admin API, /comms status and logs, direct Redis clients).
// The stalled-peer and stalled-QUIT cases live in redis_status_slow_spec.js.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { onCommands } = require("./helpers/resp-peer");
const { EventEmitter, once, on } = require("node:events");
const { directRedis, redisConfigNode, redisOptions } = require("./helpers/deployment");
const { complete, debug, flow, inject } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const T = { timeout: 30_000 };
const KEY = "test:t4:status:";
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
const MAX_RESPONSE_MS = 11_000;

// Env vars are read by the Node-RED child: set them before it starts.
const ENV = {};
function redisUrl() {
  const o = redisOptions();
  const auth = o.password
    ? `${encodeURIComponent(o.username || "default")}:${encodeURIComponent(o.password)}@`
    : "";
  return `redis://${auth}${o.host}:${o.port}`;
}

// A port that refuses connections: listen on port 0, read the port, close.
async function closedPort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

// A TCP server; onConnection(socket) decides how it misbehaves. `events` emits "closed".
async function listenTcp(onConnection) {
  const sockets = new Set();
  const events = new EventEmitter();
  const server = net.createServer((socket) => {
    sockets.add(socket);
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
    closeAll() {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    },
  };
}

async function socketsClosed(peer) {
  const signal = AbortSignal.timeout(10_000);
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

// Answers like a sentinel that knows one master (and replica) at host:port.
function fakeSentinel(host, port) {
  return listenTcp((socket) => {
    onCommands(socket, (words) => {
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
    });
  });
}

// A proxy to the real Redis that answers QUIT with an error and never forwards it: only the
// node's fallback disconnect() can end the connection.
async function quitRejectingProxy(target) {
  const proxy = await listenTcp((client) => {
    const upstream = net.connect(target.port, target.host);
    upstream.on("error", () => {});
    client.on("close", () => upstream.destroy());
    onCommands(client, (words, _, raw) => {
      if (words[0] === "quit") {
        proxy.quitRejected = true;
        client.write("-ERR quit refused\r\n");
      } else {
        upstream.write(raw);
      }
    });
    upstream.on("data", (buf) => client.write(buf));
  });
  return proxy;
}

describe("node status and test-connection route", () => {
  let nr;
  let client;
  let bad; // options of a closed port, no retry
  let good;

  const statusOf = async (id, predicate) =>
    (await nr.waitFor("status", (d, rec) => rec.id === id && predicate(d))).data;
  const green = (d) => d.fill === "green";
  const red = (d) => d.fill === "red";
  const text = (t) => (d) => d.text === t;

  // Runs `run` while a MONITOR client watches; returns each connection seen (by its
  // CLIENT SETNAME) with whether it sent QUIT. A barrier ECHO from another connection ends
  // the watch: MONITOR keeps execution order, so every earlier command has been delivered.
  const watchQuits = async (run) => {
    const monitor = directRedis({ monitor: true, maxRetriesPerRequest: 0 });
    try {
      const records = on(monitor, "monitor", { signal: AbortSignal.timeout(30_000) });
      const entered = on(monitor, "monitoring", { signal: AbortSignal.timeout(10_000) });
      for await (const _ of entered) {
        break;
      }
      await run();
      const barrier = `t4-barrier-${++barriers}`;
      await client.call("ECHO", barrier);
      const names = new Map(); // source address -> connection name
      const quit = new Set();
      for await (const [, args, src] of records) {
        const cmd = args.map((a) => String(a).toLowerCase());
        if (cmd[0] === "echo" && cmd[1] === barrier) {
          break;
        }
        if (cmd[0] === "client" && cmd[1] === "setname") {
          names.set(src, cmd[2]);
        } else if (cmd[0] === "quit") {
          quit.add(src);
        }
      }
      return [...names].map(([src, name]) => ({ name, quit: quit.has(src) }));
    } finally {
      monitor.disconnect();
    }
  };
  let barriers = 0;
  const connectionsNamed = async (prefix) =>
    (await client.client("LIST")).split("\n").filter((l) => l.includes(`name=${prefix}`)).length;

  before(async () => {
    const port = await closedPort();
    bad = {
      host: "127.0.0.1",
      port,
      retryStrategy: null,
      maxRetriesPerRequest: 1,
      connectTimeout: 300,
    };
    ENV.NODE_RED_REDIS_TEST_OPTIONS = JSON.stringify({
      ...redisOptions(),
      connectionName: "t4-route-env",
    });
    ENV.NODE_RED_REDIS_TEST_URL = redisUrl();
    ENV.T4_SECRET_JSON = JSON.stringify({ ...bad, username: "app", password: SECRET });
    ENV.T4_SECRET_URI = `redis://app:${SECRET}@127.0.0.1:${port}`;
    ENV.T4_MARKER = JSON.stringify(bad);
    ENV["T4.DOTTED.OPTIONS"] = JSON.stringify({ ...redisOptions(), connectionName: "t4-dotted" });
    for (const [k, v] of Object.entries(ENV)) {
      process.env[k] = v;
    }
    nr = await startNodeRed();
    try {
      client = directRedis({ commandTimeout: 10_000 });
      good = redisConfigNode("cfg-good", "GoodConn");
    } catch (err) {
      await nr.stop();
      throw err;
    }
  });

  after(async () => {
    try {
      if (client) {
        const keys = await client.keys(KEY + "*");
        if (keys.length > 0) {
          await client.del(keys);
        }
      }
    } finally {
      try {
        client?.disconnect();
      } finally {
        for (const k of Object.keys(ENV)) {
          delete process.env[k];
        }
        await nr?.stop();
      }
    }
  });

  const badConfig = (id = "cfg-bad") => redisConfigNode(id, "BadConn", bad);

  // ── reachable and unreachable status, one table (S5) ───────────────────────
  it("every node type shows connected, or red when Redis is unreachable", T, async () => {
    // [row, node props, also deployed against the closed port, text when connected]
    const rows = [
      ["in-blpop", { type: "redis-in", command: "blpop", topic: KEY + "blpop", timeout: 1 }, true],
      ["in-sub", { type: "redis-in", command: "subscribe", topic: KEY + "sub", timeout: 0 }, false],
      [
        "in-psub",
        { type: "redis-in", command: "psubscribe", topic: KEY + "p*", timeout: 0 },
        false,
      ],
      ["out", { type: "redis-out", command: "rpush", topic: KEY + "out" }, true],
      ["cmd", { type: "redis-command", command: "GET", topic: "", params: "[]" }, true],
      ["lua", { type: "redis-lua-script", func: "return 1", keyval: 0, stored: false }, true],
      [
        "lua-stored",
        { type: "redis-lua-script", func: "return 1", keyval: 0, stored: true },
        false,
        "script loaded",
      ],
      ["inst", { type: "redis-instance", topic: "t4Client", location: "global" }, true],
    ];
    const nodes = [];
    for (const [row, props, both] of rows) {
      const base = { obj: false, groupname: "", consumername: "", block: false, wires: [[]] };
      nodes.push({ ...base, id: `good-${row}`, server: "cfg-good", ...props });
      if (both) {
        nodes.push({ ...base, id: `bad-${row}`, server: "cfg-bad", ...props });
      }
    }
    await nr.deploy([good, badConfig(), ...flow(nodes)]);
    for (const [row, , both, connected = "connected"] of rows) {
      const s = await statusOf(`good-${row}`, green);
      assert.equal(s.text, connected, row);
      if (both) {
        assert.equal((await statusOf(`bad-${row}`, red)).fill, "red", row);
      }
    }
  });

  // ── reconnect and join ─────────────────────────────────────────────────────
  it("CLIENT KILL shows reconnecting, then connected, and the node continues", T, async () => {
    const name = "t4-status-rc";
    const key = KEY + "rc";
    await client.del(key);
    await nr.deploy([
      redisConfigNode("cfg-rc", "Rc", { connectionName: name }),
      ...flow(
        inject("rc-inj", "after-kill", ["rc-out"]),
        {
          id: "rc-out",
          type: "redis-out",
          server: "cfg-rc",
          command: "rpush",
          topic: key,
          wires: [],
        },
        complete("rc-done", ["rc-out"], ["rc-dbg"]),
        debug("rc-dbg")
      ),
    ]);
    await statusOf("rc-out", green);
    const line = (await client.client("LIST")).split("\n").find((l) => l.includes(`name=${name}`));
    const cursor = nr.mark();
    await client.client("KILL", "ID", line.match(/\bid=(\d+)/)[1]);
    await nr.waitFor("status", (d, rec) => rec.id === "rc-out" && d.text === "connected", {
      after: cursor,
      sequence: [(d, rec) => rec.id === "rc-out" && d.text === "reconnecting"],
    });
    const sent = nr.mark();
    await nr.inject("rc-inj");
    await nr.waitFor("debug", (d) => d.id === "rc-dbg", { after: sent });
    assert.deepEqual(await client.lrange(key, 0, -1), ["after-kill"]);
  });

  // Join while reconnecting: test/redis_connections_spec.js (the join status comes from
  // attachStatusListeners; a real reconnect window cannot be held open from the flow).
  it("a node that joins an ended connection gets that status", T, async () => {
    const out = (id, server) => ({
      id,
      type: "redis-out",
      server,
      command: "rpush",
      topic: KEY + "join",
      wires: [],
    });
    // No retry: the client ends; a later node sees "disconnected".
    await nr.deploy([badConfig("cfg-end"), ...flow(out("je-a", "cfg-end"))]);
    await statusOf("je-a", text("disconnected"));
    await nr.deploy(
      [badConfig("cfg-end"), ...flow(out("je-a", "cfg-end"), out("je-b", "cfg-end"))],
      "nodes"
    );
    const joined = await statusOf("je-b", () => true);
    assert.equal(joined.text, "disconnected");
    assert.equal(joined.fill, "red");
  });

  // ── option compatibility rule (P2c) ────────────────────────────────────────
  it("maintNotifications is disabled with enableOfflineQueue false unless set", T, async () => {
    // Redis servers reject CLIENT MAINT_NOTIFICATIONS and MONITOR does not show it, so a fake
    // server records the commands each configuration sends in its handshake.
    const rows = [
      ["default", {}, true],
      ["noqueue", { enableOfflineQueue: false }, false],
      ["explicit", { enableOfflineQueue: false, maintNotifications: "auto" }, true],
    ];
    const peers = [];
    try {
      for (const [n] of rows) {
        const seen = [];
        const peer = await listenTcp((socket) => {
          onCommands(socket, (words) => {
            seen.push(words);
            socket.write(words[0] === "hello" ? "%1\r\n+server\r\n+redis\r\n" : "+OK\r\n");
          });
        });
        peer.seen = seen;
        peers.push(peer);
      }
      await nr.deploy([
        ...rows.map(([n, o], i) =>
          redisConfigNode("cfg-" + n, "Maint " + n, {
            host: "127.0.0.1",
            port: peers[i].port,
            protocol: 3,
            enableReadyCheck: false,
            ...o,
          })
        ),
        ...flow(
          rows.map(([n]) => ({
            id: "out-" + n,
            type: "redis-out",
            server: "cfg-" + n,
            command: "rpush",
            topic: KEY + "maint",
            wires: [],
          }))
        ),
      ]);
      for (const [n] of rows) {
        await statusOf("out-" + n, green); // ready comes after the whole handshake
      }
      rows.forEach(([n, , expected], i) => {
        const sent = peers[i].seen;
        assert.ok(
          sent.some((c) => c[0] === "hello"),
          n
        );
        assert.equal(
          sent.some((c) => c[0] === "client" && c[1] === "maint_notifications"),
          expected,
          n
        );
      });
    } finally {
      peers.forEach((peer) => peer.closeAll());
    }
  });

  // ── close ──────────────────────────────────────────────────────────────────
  it(
    "non-blocking nodes quit gracefully; a blocking redis-in disconnects without QUIT",
    T,
    async () => {
      const mk = (id, props) => ({ id, server: "cfg-" + id, wires: [[]], ...props });
      const nodes = [
        mk("q-out", { type: "redis-out", command: "rpush", topic: KEY + "q", obj: false }),
        mk("q-cmd", { type: "redis-command", command: "GET", topic: "", params: "[]" }),
        mk("q-lua", { type: "redis-lua-script", func: "return 1", keyval: 0, stored: false }),
      ];
      const configs = (list) =>
        list.map((n) =>
          redisConfigNode(n.server, "Conn " + n.id, { connectionName: "t4-" + n.server })
        );
      const seen = await watchQuits(async () => {
        await nr.deploy([...configs(nodes), ...flow(nodes)]);
        for (const n of nodes) {
          await statusOf(n.id, green);
        }
        await nr.deploy([]);
      });
      assert.deepEqual(
        seen
          .filter((c) => c.name.startsWith("t4-cfg-q-"))
          .map((c) => [c.name, c.quit])
          .sort(),
        ["cmd", "lua", "out"].map((n) => [`t4-cfg-q-${n}`, true])
      );
      assert.equal(await connectionsNamed("t4-cfg-q-"), 0);

      // Blocking read: QUIT would queue behind the read, so the node disconnects at once.
      const blocking = mk("q-in", {
        type: "redis-in",
        command: "blpop",
        topic: KEY + "qin",
        obj: false,
        timeout: 1,
        groupname: "",
        consumername: "",
      });
      let cursor;
      const blockingSeen = await watchQuits(async () => {
        await nr.deploy([...configs([blocking]), ...flow(blocking)]);
        await statusOf("q-in", green);
        cursor = nr.mark();
        await nr.deploy([]);
      });
      assert.deepEqual(blockingSeen, [{ name: "t4-cfg-q-in", quit: false }]);
      assert.equal(await connectionsNamed("t4-cfg-q-"), 0);
      // Close clears the status to empty.
      await nr.waitFor("status", (d, rec) => rec.id === "q-in" && Object.keys(d).length === 0, {
        after: cursor,
      });
    }
  );

  it("a rejected QUIT falls back to disconnect() at once", T, async () => {
    const proxy = await quitRejectingProxy(redisOptions());
    try {
      await nr.deploy([
        redisConfigNode("cfg-rq", "Rq", { host: "127.0.0.1", port: proxy.port }),
        ...flow({
          id: "rq-out",
          type: "redis-out",
          server: "cfg-rq",
          command: "rpush",
          topic: KEY + "rq",
          wires: [],
        }),
      ]);
      await statusOf("rq-out", green);
      assert.equal(proxy.sockets.size > 0, true);
      const started = Date.now();
      await nr.deploy([]);
      const elapsed = Date.now() - started;
      await socketsClosed(proxy); // only the node's disconnect() can close it
      assert.ok(proxy.quitRejected, "the proxy received QUIT and answered with an error");
      assert.ok(
        elapsed < 1900,
        `a rejected QUIT must not wait for the graceful timeout: ${elapsed}`
      );
    } finally {
      proxy.closeAll();
    }
  });

  // ── missing or invalid redis-config ────────────────────────────────────────
  it("logs a clear error for a missing config node and for unusable options", T, async () => {
    const out = (id, server) => ({
      id,
      type: "redis-out",
      server,
      command: "rpush",
      topic: KEY + "missing",
      obj: false,
      wires: [],
    });
    await nr.deploy([
      {
        id: "cfg-badopts",
        type: "redis-config",
        name: "BadOpts",
        options: "{not valid json",
        optionsType: "json",
        cluster: false,
      },
      // Valid JSON that ioredis rejects in its constructor (lib/connections.js getConn).
      redisConfigNode("cfg-throws", "Throws", { protocol: 2, replyMapping: "resp3" }),
      ...flow(
        out("miss-1", "nonexistent-config"),
        out("miss-2", "cfg-badopts"),
        out("miss-3", "cfg-throws")
      ),
    ]);
    const first = await nr.waitFor("error", (l) => /miss-1/.test(l));
    assert.match(first.data, /redis-config/i);
    assert.doesNotMatch(first.data, /Cannot read propert/);
    const second = await nr.waitFor("error", (l) => /miss-2/.test(l));
    assert.match(second.data, /redis-config|options/i);
    assert.doesNotMatch(second.data, /Cannot read propert|setMaxListeners/);
    // The package's own log line: Node-RED also logs the rethrown error under redis-out:miss-3.
    const third = await nr.waitFor(
      "error",
      (l) => /redis-config:Throws/.test(l) && /replyMapping is only supported/.test(l)
    );
    assert.doesNotMatch(third.data, /Cannot read propert/);
  });

  // ── test-connection route ──────────────────────────────────────────────────
  describe("POST /redis-config/test", () => {
    // nr.api throws on a non-2xx status and hides the body, so call the route directly.
    async function post(body, status) {
      const started = Date.now();
      const res = await fetch(nr.base + "/redis-config/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "cfg-good", cluster: false, optionsType: "json", ...body }),
        signal: AbortSignal.timeout(MAX_RESPONSE_MS),
      });
      const json = await res.json();
      assert.equal(res.status, status, JSON.stringify(json));
      assert.ok(Date.now() - started < MAX_RESPONSE_MS);
      for (const key of Object.keys(json)) {
        assert.ok(ALLOWED_KEYS.includes(key), `unexpected response key ${key}`);
      }
      return json;
    }

    before(async () => {
      await nr.deploy([good, badConfig()]);
    });

    it("passes with JSON, env JSON and env URL options, and quits the test client", T, async () => {
      const rows = [
        { options: JSON.stringify({ ...redisOptions(), connectionName: "t4-route-json" }) },
        { optionsType: "env", options: "NODE_RED_REDIS_TEST_OPTIONS" },
        { optionsType: "env", options: "NODE_RED_REDIS_TEST_URL" },
        // env options win over the saved (closed-port) config of that node
        { id: "cfg-bad", optionsType: "env", options: "NODE_RED_REDIS_TEST_OPTIONS" },
      ];
      const seen = await watchQuits(async () => {
        for (const row of rows) {
          const body = await post(row, 200);
          assert.equal(body.success, true);
          assert.equal(body.response, "PONG");
          assert.match(body.message, /PING -> PONG/);
          assert.ok(body.events.some((e) => e.event === "ready"));
        }
      });
      const named = seen.filter((c) => c.name.startsWith("t4-route-"));
      assert.deepEqual(named.map((c) => c.name).sort(), [
        "t4-route-env",
        "t4-route-env",
        "t4-route-json",
      ]);
      assert.ok(
        named.every((c) => c.quit),
        "the test client quits gracefully"
      );
    });

    it("rejects an unset env var with a clear 400", T, async () => {
      const missing = await post({ optionsType: "env", options: "T4_NOT_SET" }, 400);
      assert.equal(missing.success, false);
      assert.equal(missing.message, "Connection test failed: Environment variable is not set");
      assert.doesNotMatch(JSON.stringify(missing), /T4_NOT_SET/);
    });

    it(
      "looks up any env name, such as one with a dot, and never echoes a missing name",
      T,
      async () => {
        const cursor = nr.mark();
        const ok = await post({ optionsType: "env", options: "${T4.DOTTED.OPTIONS}" }, 200);
        assert.equal(ok.success, true);
        const missing = await post({ optionsType: "env", options: "T4.NOT.SET" }, 400);
        assert.equal(missing.message, "Connection test failed: Environment variable is not set");
        assert.doesNotMatch(JSON.stringify(missing), /T4\.NOT\.SET/);
        // A config node with the same dotted name connects; an unset one logs a fixed error.
        const redisOut = (id, server) => ({
          id,
          type: "redis-out",
          server,
          command: "rpush",
          topic: KEY + "dot",
          obj: false,
          wires: [],
        });
        const envConfig = (id, name) => ({
          id,
          type: "redis-config",
          name: "Env " + id,
          options: name,
          optionsType: "env",
          cluster: false,
        });
        await nr.deploy([
          envConfig("cfg-dot", "T4.DOTTED.OPTIONS"),
          envConfig("cfg-dot-miss", "T4.NOT.SET"),
          ...flow(redisOut("dot-out", "cfg-dot"), redisOut("dot-miss", "cfg-dot-miss")),
        ]);
        await statusOf("dot-out", green);
        await nr.waitFor("error", (l) => /Environment variable is not set/.test(l), {
          after: cursor,
        });
        const named = nr.history(cursor).filter((r) => /T4\.NOT\.SET/.test(JSON.stringify(r.data)));
        assert.deepEqual(named, []);
        await nr.deploy([good, badConfig()]);
      }
    );

    it(
      "keeps every secret out of the responses and the log; only allowlisted fields",
      T,
      async () => {
        const cursor = nr.mark();
        const closed = await post({ options: JSON.stringify(bad) }, 500);
        assert.equal(closed.success, false);
        assert.equal(closed.code, "ECONNREFUSED");
        assert.equal(closed.message, "Connection test failed: Connection refused");
        assert.ok(Array.isArray(closed.events) && closed.events.length > 0);
        const bodies = [closed];
        bodies.push(await post({ optionsType: "env", options: "T4_SECRET_JSON" }, 500));
        bodies.push(await post({ optionsType: "env", options: "T4_SECRET_URI" }, 500));
        // A Redis that completes the handshake and refuses PING with the secret in the error.
        const peer = await listenTcp((socket) => {
          onCommands(socket, (words) => {
            if (words[0] === "hello") {
              socket.write("%1\r\n+server\r\n+redis\r\n");
            } else if (words[0] === "ping") {
              socket.write(`-NOPERM ${SECRET} boom\r\n`);
            } else {
              socket.write("+OK\r\n");
            }
          });
        });
        try {
          const opts = {
            host: "127.0.0.1",
            port: peer.port,
            enableReadyCheck: false,
            commandTimeout: 500,
          };
          const refused = await post({ options: JSON.stringify(opts) }, 500);
          assert.equal(refused.code, "NOPERM", JSON.stringify(refused));
          assert.equal(refused.message, "Connection test failed: Permission denied");
          bodies.push(refused);
        } finally {
          peer.closeAll();
        }
        const invalid = await post({ options: `{"password":"${SECRET}"` }, 400);
        assert.equal(invalid.message, "Connection test failed: Invalid Redis connection JSON");
        const badName = await post(
          { optionsType: "env", options: `redis://app:${SECRET}@127.0.0.1:6379` },
          400
        );
        assert.equal(badName.message, "Connection test failed: Environment variable is not set");
        bodies.push(invalid, badName);
        for (const body of bodies.slice(1, 4)) {
          assert.equal(body.success, false);
        }
        // The last failed test ends the log: collect every line after the cursor up to it.
        await post({ optionsType: "env", options: "T4_MARKER" }, 500);
        const lines = [];
        let events = 0;
        await nr.waitFor(
          "log",
          (l) => {
            lines.push(l);
            events += /^events: /.test(l) ? 1 : 0;
            return events === 5; // closed, two secret envs, the refusing peer, the marker
          },
          { after: cursor }
        );
        const log = lines.join("\n");
        assert.match(log, /ECONNREFUSED/);
        assert.match(log, /options: inline JSON/);
        assert.match(log, /options: \[env\]/);
        assert.doesNotMatch(JSON.stringify(bodies), new RegExp(SECRET));
        assert.doesNotMatch(log, new RegExp(SECRET));
      }
    );

    it(
      "a PING answered with anything but PONG fails with BAD_PONG and the client closes",
      T,
      async () => {
        // handshake as a Redis would, then PING -> +NOTPONG; the peer never closes the socket
        const peer = await listenTcp((socket) => {
          onCommands(socket, (words) => {
            if (words[0] === "hello") {
              socket.write("%1\r\n+server\r\n+redis\r\n");
            } else if (words[0] === "ping") {
              socket.write("+NOTPONG\r\n");
            } else {
              socket.write("+OK\r\n");
            }
          });
        });
        try {
          const options = { host: "127.0.0.1", port: peer.port, enableReadyCheck: false };
          const body = await post({ options: JSON.stringify(options) }, 500);
          assert.equal(body.success, false);
          assert.equal(body.code, "BAD_PONG");
          await socketsClosed(peer); // only the client can have closed it
        } finally {
          peer.closeAll();
        }
      }
    );

    // The fake Sentinel stays: a real Sentinel never names a wrong-role node on request, and a
    // -role ACL user would have to exist on every data node (ACL users do not replicate). The
    // normal primary and replica ROLE checks run on sentinel-auth (redis_sentinel_deployment_spec).
    describe("sentinel role verification", () => {
      const ROLE_USER = "t4status-role-user";

      async function sentinelBody(extra, status) {
        const o = redisOptions();
        const sentinel = await fakeSentinel(o.host, o.port);
        try {
          const options = JSON.stringify({
            sentinels: [{ host: "127.0.0.1", port: sentinel.port }],
            name: "mymaster",
            username: o.username,
            password: o.password,
            ...extra,
          });
          return await post({ options }, status);
        } finally {
          sentinel.closeAll();
        }
      }

      it("fails on a role mismatch with the ready check off, or with INFO denied", T, async () => {
        const off = await sentinelBody({ role: "slave", enableReadyCheck: false }, 500);
        assert.equal(off.code, "ROLE_MISMATCH");
        try {
          await client.acl("SETUSER", ROLE_USER, "on", ">t4pass", "~*", "+@all", "-info");
          const denied = await sentinelBody(
            { role: "slave", username: ROLE_USER, password: "t4pass" },
            500
          );
          assert.equal(denied.code, "ROLE_MISMATCH");
        } finally {
          await client.acl("DELUSER", ROLE_USER);
        }
      });

      it("reports roleVerified false when ROLE is denied", T, async () => {
        try {
          await client.acl("SETUSER", ROLE_USER, "on", ">t4pass", "~*", "+@all", "-role");
          const body = await sentinelBody({ username: ROLE_USER, password: "t4pass" }, 200);
          assert.equal(body.success, true);
          assert.equal(body.roleVerified, false);
        } finally {
          await client.acl("DELUSER", ROLE_USER);
        }
      });
    });
  });
});
