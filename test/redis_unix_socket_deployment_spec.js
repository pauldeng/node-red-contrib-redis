"use strict";

// Proves the redis-config Unix socket transport (the Single-mode Transport selector)
// end-to-end against a real Redis process with TCP disabled entirely, on the real Node-RED
// harness: the config-node connection test succeeds and a redis-command round trip works over
// the socket. The socket file lives in a host directory created and removed by
// scripts/run-deployment-tests.js for this one deployment (single-unix); only
// REDIS_UNIX_SOCKET_PATH is read here.
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Redis = require("ioredis");
const { startNodeRed } = require("./helpers/node-red");
const { caseFlow, runSequence } = require("./helpers/topology");

// Only the single-unix deployment has the socket; elsewhere the options would be {} and every
// case would silently run over TCP.
const socketPath = process.env.REDIS_UNIX_SOCKET_PATH;
const describeUnix =
  process.env.REDIS_DEPLOYMENT === "single-unix" && socketPath
    ? describe
    : (name, fn) =>
        describe.skip(
          `${name} (needs REDIS_DEPLOYMENT=single-unix and REDIS_UNIX_SOCKET_PATH)`,
          fn
        );

const P = "test:t4:unix:";
const CONN_NAME = "t4-unix";
const options = () => ({ path: process.env.REDIS_UNIX_SOCKET_PATH });
const config = {
  id: "config1",
  type: "redis-config",
  name: "Local",
  options: JSON.stringify({ ...options(), connectionName: CONN_NAME }),
  optionsType: "json",
  cluster: false,
};

const cases = [
  {
    id: "set",
    command: "SET",
    topic: `${P}string`,
    payload: "value",
    check: `assert.equal(msg.payload, "OK");`,
  },
  { id: "get", command: "GET", topic: `${P}string`, check: `assert.equal(msg.payload, "value");` },
];

describeUnix("Unix socket transport (TCP disabled)", () => {
  let nr;
  let client;

  before(async () => {
    assert.ok(fs.statSync(socketPath).isSocket(), `${socketPath} is not a Unix socket`);
    nr = await startNodeRed();
    try {
      client = new Redis(options());
      await nr.deploy(caseFlow(config, cases));
    } catch (err) {
      client?.disconnect();
      await nr.stop();
      throw err;
    }
  });

  after(async () => {
    try {
      // the TCP helpers cannot reach this deployment: clean up over the socket
      for (const key of await client.keys(`${P}*`)) {
        await client.del(key);
      }
    } finally {
      client.disconnect();
      await nr.stop();
    }
  });

  it(
    "redis-config's connection test succeeds over a Unix socket path",
    { timeout: 30_000 },
    async () => {
      const res = await nr.api("POST", "/redis-config/test", {
        id: "config1",
        cluster: false,
        optionsType: "json",
        options: JSON.stringify(options()),
      });
      assert.equal(res.success, true);
      assert.equal(res.response, "PONG");
      assert.match(res.message, /PING -> PONG/);
    }
  );

  it(
    "runs redis-command traffic over the socket with no TCP port involved",
    { timeout: 30_000 },
    async () => {
      await runSequence(nr, cases);
      // server side: the node's named connection is on the socket
      const named = (await client.client("list"))
        .split("\n")
        .filter((line) => line.includes(` name=${CONN_NAME} `));
      assert.ok(named.length >= 1, "the node opened no connection");
      // the container sees the socket at its own path: the U flag marks a Unix socket client
      for (const line of named) {
        assert.match(line, /\saddr=\/\S+\.sock:0\s/, line);
        assert.match(line, /\sflags=\w*U/, line);
      }
    }
  );
});
