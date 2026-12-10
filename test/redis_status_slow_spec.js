"use strict";
// Slow, local-only cases moved out of redis_status_spec.js (docs/PLAN.md 9.5): a stalled peer
// must not hang the connection test, and a stalled QUIT must not hang node close. Each case
// waits up to 40 s, so this spec runs in `npm test` and not in CI_SPECS.
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("assert");
const net = require("net");
const { EventEmitter, once, on } = require("node:events");
const helper = require("node-red-node-test-helper");
const redisNode = require("../redis.js");
const { hadStatus } = require("./helpers/wait");
const { redisConfigNode, redisOptions } = require("./helpers/deployment");

helper.init(require.resolve("node-red"));

const GOOD_CONFIG = redisConfigNode("cfg-good", "GoodConn");
const MAX_RESPONSE_MS = 11000;
const ALLOWED_KEYS = [
  "success",
  "code",
  "message",
  "response",
  "roleVerified",
  "durationMs",
  "events",
];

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

// Answers like a sentinel that knows one master at `host:port`.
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

describe("slow connection cases", () => {
  beforeEach(async function () {
    await helper.startServer();
  });
  afterEach(async function () {
    await helper.unload();
    await helper.stopServer();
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
});
