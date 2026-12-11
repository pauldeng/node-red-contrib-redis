"use strict";
// redis-config secrets: the `secrets` credential reaches the Redis client (a fake server
// records the AUTH it receives), and no secret appears in the flow read back from GET /flows.
// The end-to-end case needs the auth deployment (REDIS_PASSWORD).
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { onCommands } = require("./helpers/resp-peer");
const { EventEmitter, once } = require("node:events");
const { mergeSecrets } = require("../lib/args");
const { redisOptions } = require("./helpers/deployment");
const { check, debug, flow, inject } = require("./helpers/flows");
const { startNodeRed } = require("./helpers/node-red");

const T = { timeout: 30_000 };

function resp(value) {
  return Array.isArray(value)
    ? "*" + value.length + "\r\n" + value.map(resp).join("")
    : "$" + String(value).length + "\r\n" + value + "\r\n";
}

// A fake Redis that records every byte it receives. `masterPort` makes it answer as a sentinel.
async function recorder(masterPort) {
  const events = new EventEmitter();
  const sockets = new Set();
  let text = "";
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", (buf) => {
      text += buf.toString();
      events.emit("data");
    });
    onCommands(socket, (words) => {
      if (words[0] === "hello") {
        socket.write("%1\r\n+server\r\n+redis\r\n");
      } else if (masterPort && words[1] === "get-master-addr-by-name") {
        socket.write(resp(["127.0.0.1", String(masterPort)]));
      } else {
        socket.write("+OK\r\n");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    text: () => text,
    // Resolves once `needle` has arrived (checked first, then on each data event).
    async received(needle) {
      const signal = AbortSignal.timeout(15_000);
      while (!text.includes(needle)) {
        await once(events, "data", { signal });
      }
    },
    closeAll() {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    },
  };
}

describe("redis-config credential secrets", () => {
  let nr;
  const peers = [];

  before(async () => {
    // peers: 0 single, 1 legacy, 2 env, 3 cluster idx0, 4 cluster seed 0 (no password), 5 master,
    // 6 sentinel, 7 cluster seed 1 (password at index 1)
    for (let i = 0; i < 6; i++) {
      peers.push(await recorder());
    }
    peers.push(await recorder(peers[5].port));
    peers.push(await recorder()); // 7: second cluster seed (index 1)
    process.env.T4_CRED_ENV_OPTS = JSON.stringify({ host: "127.0.0.1", port: peers[2].port });
    nr = await startNodeRed();
  });

  after(async () => {
    delete process.env.T4_CRED_ENV_OPTS;
    peers.forEach((p) => p.closeAll());
    await nr?.stop();
  });

  const cfg = (id, options, secrets, extra = {}) => ({
    id,
    type: "redis-config",
    name: "cred " + id,
    options: typeof options === "string" ? options : JSON.stringify(options),
    optionsType: "json",
    cluster: false,
    ...(secrets ? { credentials: { secrets: JSON.stringify(secrets) } } : {}),
    ...extra,
  });
  const out = (id, server) => ({
    id,
    type: "redis-out",
    server,
    command: "rpush",
    topic: "test:t4:cred",
    obj: false,
    wires: [],
  });
  const at = (peer) => ({ host: "127.0.0.1", port: peer.port, enableReadyCheck: false });

  it(
    "merges the secrets credential into the options; the flow read back has no secret",
    T,
    async () => {
      const secrets = {
        single: "pw-single-7c1",
        legacy: "pw-legacy-embedded",
        ignored: "pw-env-ignored",
        idx1: "pw-cluster-idx1",
        cluster0: "pw-cluster-idx0",
        data: "pw-sentinel-data",
        sentinel: "pw-sentinel-auth",
      };
      const configs = [
        cfg("c-single", at(peers[0]), { password: secrets.single }),
        // A legacy password embedded in the options is kept when there is no credential.
        cfg("c-legacy", { ...at(peers[1]), password: secrets.legacy }),
        // Env mode never merges the credential.
        cfg("c-env", "T4_CRED_ENV_OPTS", { password: secrets.ignored }, { optionsType: "env" }),
        // Cluster: per-node passwords by index; the first node with one authenticates.
        cfg(
          "c-cl0",
          [{ host: "127.0.0.1", port: peers[3].port }],
          { nodes: [secrets.cluster0] },
          { cluster: true }
        ),
        cfg(
          "c-cl1",
          [
            { host: "127.0.0.1", port: peers[4].port },
            { host: "127.0.0.1", port: peers[7].port },
          ],
          { nodes: ["", secrets.idx1] },
          { cluster: true }
        ),
        cfg(
          "c-sent",
          {
            sentinels: [{ host: "127.0.0.1", port: peers[6].port }],
            name: "mymaster",
            enableReadyCheck: false,
          },
          { password: secrets.data, sentinelPassword: secrets.sentinel }
        ),
      ];
      await nr.deploy([...configs, ...flow(configs.map((c) => out("o-" + c.id, c.id)))]);
      await peers[0].received(secrets.single);
      await peers[1].received(secrets.legacy);
      await peers[3].received(secrets.cluster0);
      // ioredis applies one cluster password to every seed, so the handshake cannot prove the
      // index: the mergeSecrets test below pins it
      await peers[7].received(secrets.idx1);
      await peers[5].received(secrets.data);
      await peers[6].received(secrets.sentinel);
      await nr.waitFor("status", (d, rec) => rec.id === "o-c-env" && d.fill === "green");
      assert.doesNotMatch(peers[2].text(), new RegExp(secrets.ignored));

      const flows = JSON.stringify(await nr.api("GET", "/flows"));
      assert.match(flows, /c-single/);
      for (const secret of Object.values(secrets).filter((s) => s !== secrets.legacy)) {
        assert.ok(!flows.includes(secret), `GET /flows exposes ${secret}`);
      }
    }
  );

  it("mergeSecrets keeps each cluster seed password at its own index", () => {
    const seeds = () => [
      { host: "a", port: 1 },
      { host: "b", port: 2 },
    ];
    const first = mergeSecrets(seeds(), { nodes: ["pw0", ""] });
    assert.deepEqual(first, [
      { host: "a", port: 1, password: "pw0" },
      { host: "b", port: 2 },
    ]);
    const second = mergeSecrets(seeds(), { nodes: ["", "pw1"] });
    assert.deepEqual(second, [
      { host: "a", port: 1 },
      { host: "b", port: 2, password: "pw1" },
    ]);
  });

  it(
    "authenticates with the secrets credential against a password-protected Redis",
    T,
    async (t) => {
      const { host, port, username, password } = redisOptions();
      if (!password) {
        t.skip("needs REDIS_PASSWORD (auth deployment)");
        return;
      }
      const base = { host, port, ...(username ? { username } : {}) };
      const get = (id, server) => [
        inject("inj-" + id, undefined, ["cmd-" + id], "test:t4:cred:probe"),
        {
          id: "cmd-" + id,
          type: "redis-command",
          server,
          command: "GET",
          name: "GET",
          topic: "test:t4:cred:probe",
          params: "[]",
          wires: [["chk-" + id]],
        },
        check("chk-" + id, "assert.ok(msg.payload === null || typeof msg.payload === 'string');", [
          "dbg-" + id,
        ]),
        debug("dbg-" + id),
      ];
      await nr.deploy([
        cfg("with", base, { password }),
        cfg("without", base),
        ...flow(get("with", "with"), get("without", "without")),
      ]);
      await nr.waitFor("status", (d, rec) => rec.id === "cmd-with" && d.fill === "green");
      const cursor = nr.mark();
      await nr.inject("inj-with");
      const hit = await nr.waitFor("debug", (d) => d.id === "dbg-with", { after: cursor });
      assert.deepEqual(hit.data.msg.payload, { ok: true });
      // Without the credential Redis refuses the connection.
      const refused = await nr.waitFor(
        "status",
        (d, rec) => rec.id === "cmd-without" && d.fill === "red"
      );
      assert.match(refused.data.text, /NOAUTH|WRONGPASS|Authentication/i);
    }
  );
});
