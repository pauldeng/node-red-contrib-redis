"use strict";
// Slow, local-only cases: a stalled peer must not hang the test-connection
// route, and a stalled QUIT must not hang node close. Each case waits up to 40 s, so this spec
// runs in `npm test` and not in CI_SPECS.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { onCommands } = require("./helpers/resp-peer");
const { EventEmitter, once, on } = require("node:events");
const { redisConfigNode, redisOptions } = require("./helpers/deployment");
const { flow } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const MAX_RESPONSE_MS = 11_000;
const ALLOWED_KEYS = [
  "success",
  "code",
  "message",
  "response",
  "roleVerified",
  "durationMs",
  "events",
];

// A TCP server; onConnection(socket) decides how it misbehaves. `events` emits "closed".
async function listenTcp(onConnection, serverOptions = {}) {
  const sockets = new Set();
  const accepted = { count: 0 };
  const events = new EventEmitter();
  const server = net.createServer(serverOptions, (socket) => {
    sockets.add(socket);
    accepted.count++;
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
    accepted,
    events,
    closeAll() {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    },
  };
}

// Every peer socket must close on its own before the generous deadline.
async function socketsClosed(peer) {
  const signal = AbortSignal.timeout(30_000);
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

// Answers like a sentinel that knows one master at host:port. A fake because a real Sentinel
// cannot be told to name a primary that stalls.
function fakeSentinel(host, port) {
  return listenTcp((socket) => {
    onCommands(socket, (words) => {
      if (words[0] === "hello") {
        socket.write("%1\r\n+server\r\n+sentinel\r\n");
      } else if (words[0] === "client") {
        socket.write("+OK\r\n");
      } else if (words[1] === "get-master-addr-by-name") {
        socket.write(resp([host, String(port)]));
      } else {
        socket.write("*0\r\n");
      }
    });
  });
}

describe("slow connection cases", () => {
  let nr;

  before(async () => {
    nr = await startNodeRed();
  });
  after(async () => {
    await nr?.stop();
  });

  // The route answers with the allowlisted fields within its deadline.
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

  // The four stalled topologies run at the same time: each needs the full 5 s connect cap.
  it("answers within the deadline for every stalled peer", { timeout: 40_000 }, async () => {
    // Each listener is registered for cleanup as soon as it is acquired.
    const peers = [];
    const own = (peer) => {
      peers.push(peer);
      return peer;
    };
    try {
      const plain = own(await listenTcp(() => {}));
      const sentinelPeer = own(await listenTcp(() => {}));
      const primary = own(await listenTcp(() => {}));
      const sentinel = own(await fakeSentinel("127.0.0.1", primary.port));
      const seed = own(await listenTcp(() => {}));
      const long = 600_000; // far above the route's caps
      const cases = [
        {
          name: "a peer that accepts and never replies",
          peer: plain,
          body: {
            options: JSON.stringify({
              host: "127.0.0.1",
              port: plain.port,
              connectTimeout: long,
              commandTimeout: long,
              disconnectTimeout: long,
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
              sentinelCommandTimeout: long,
              connectTimeout: long,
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
              commandTimeout: long,
              connectTimeout: long,
            }),
          },
        },
        {
          name: "a stalled cluster seed",
          peer: seed,
          body: {
            cluster: true,
            options: JSON.stringify([
              { host: "127.0.0.1", port: seed.port, connectTimeout: long, commandTimeout: long },
            ]),
          },
        },
      ];
      await nr.deploy([redisConfigNode("cfg-good", "GoodConn")]);
      // A1 parallel pattern: each case runs without await and emits its result.
      const results = new EventEmitter();
      const run = async (c) => {
        try {
          const body = await post(c.body, 500);
          assert.equal(body.success, false, c.name);
          // The route reached the stalled peer, so the failure is the stall, not discovery.
          assert.ok(c.peer.accepted.count > 0, c.name + ": the peer got no connection");
          await socketsClosed(c.peer);
          results.emit("result", { name: c.name, ok: true });
        } catch (err) {
          results.emit("result", { name: c.name, ok: false, err });
        }
      };
      const pending = new Set(cases.map((c) => c.name));
      const iterator = on(results, "result", { signal: AbortSignal.timeout(35_000) });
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
      for (const peer of peers) {
        peer.closeAll();
      }
    }
  });

  // ── bounded close with a half-open peer (S10) ──────────────────────────
  it(
    "closes within the graceful timeout when QUIT stalls and disconnectTimeout is large",
    { timeout: 40_000 },
    async () => {
      // A proxy to the real Redis that stops forwarding when told to: QUIT is never sent
      // and never answered, and the proxy never closes its side (allowHalfOpen). A FIN from
      // the node is not enough: a half-closed node socket still reads. After the FIN the
      // proxy keeps writing; only a destroyed socket answers with a reset, which closes the
      // proxy's socket.
      const target = redisOptions();
      let stalled = false;
      let quitSeen = false; // the stalled QUIT reached the proxy
      let clientClosed = false; // the node's side of the socket ended
      const proxyEvents = new EventEmitter();
      const proxy = await listenTcp(
        (client) => {
          const upstream = net.connect(target.port, target.host);
          upstream.on("error", () => {});
          // Each write starts from the last one's callback: a destroyed peer resets the
          // connection, the next write fails and the socket closes; a half-closed peer keeps
          // reading, so the socket stays open until the deadline below.
          const probe = () => {
            if (!client.destroyed) {
              client.write("+late\r\n", (err) => err || setImmediate(probe));
            }
          };
          client.on("end", probe);
          client.on("close", () => {
            clientClosed = true;
            proxyEvents.emit("closed");
            upstream.destroy();
          });
          onCommands(client, (words, _, raw) => {
            if (!stalled) {
              upstream.write(raw);
            } else if (words[0] === "quit") {
              quitSeen = true;
            }
          });
          upstream.on("data", (buf) => {
            if (!stalled) {
              client.write(buf);
            }
          });
        },
        { allowHalfOpen: true }
      );
      try {
        await nr.deploy([
          redisConfigNode("cfg-proxy", "Proxy", {
            host: "127.0.0.1",
            port: proxy.port,
            disconnectTimeout: 30_000,
          }),
          ...flow({
            id: "halfopen",
            type: "redis-out",
            server: "cfg-proxy",
            command: "rpush",
            topic: "test:t4:status:halfopen",
            obj: false,
            wires: [],
          }),
        ]);
        await nr.waitFor("status", (d, rec) => rec.id === "halfopen" && d.fill === "green");
        stalled = true;
        const started = Date.now();
        await nr.deploy([]);
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 4000, `close should be bounded near 2 s, took ${elapsed}ms`);
        assert.ok(quitSeen, "the graceful QUIT was sent and swallowed by the proxy");
        // the node must destroy the socket itself: the proxy never closes or ends its side
        if (!clientClosed) {
          await once(proxyEvents, "closed", { signal: AbortSignal.timeout(5000) });
        }
      } finally {
        proxy.closeAll();
      }
    }
  );
});
