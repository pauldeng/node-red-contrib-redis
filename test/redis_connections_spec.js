"use strict";

// lib/connections.js against a real Redis: one set of client listeners for all nodes that
// share a connection (the status fan-out).
const assert = require("node:assert");
const { on } = require("node:events");
const { promisify } = require("node:util");
const { afterEach, beforeEach, describe, it } = require("node:test");
const { buildClusterClient, createConnections } = require("../lib/connections");
const { redisOptions } = require("./helpers/deployment");

const EVENTS = ["ready", "error", "close", "reconnecting", "end"];

function fakeNode(id) {
  const statuses = [];
  return { id, statuses, status: (s) => statuses.push(s) };
}

function counts(client) {
  return EVENTS.map((e) => client.listenerCount(e));
}

async function ready(client) {
  if (client.status === "ready") return;
  for await (const _ of on(client, "ready", { signal: AbortSignal.timeout(5000) })) {
    return;
  }
}

// Drops the socket and waits for the reconnect's "ready". The iterator exists before the drop,
// and the client still reports "ready" until its "close" event.
async function reconnect(client) {
  const events = on(client, "ready", { signal: AbortSignal.timeout(5000) });
  client.disconnect(true);
  for await (const _ of events) {
    return;
  }
}

describe("connection status fan-out", () => {
  let conns;
  let client;
  let refs;
  const config = { id: "cfg", name: "cfg", options: redisOptions(), cluster: false, error() {} };

  // Each getConn takes one reference; afterEach releases all of them, whatever the test did.
  function take() {
    refs++;
    return conns.getConn(config, "cfg");
  }

  beforeEach(() => {
    conns = createConnections();
    refs = 0;
    client = take();
  });

  afterEach(async () => {
    while (refs > 0) {
      refs--;
      await conns.disconnect("cfg");
    }
    if (client.status !== "end") {
      client.disconnect();
    }
  });

  it("keeps one set of client listeners for any number of nodes", async () => {
    const nodes = Array.from({ length: 12 }, (_, i) => fakeNode("n" + i));
    const before = counts(client);
    const cleanups = [conns.attachStatusListeners(nodes[0], client)];
    const withOne = counts(client);
    for (const node of nodes.slice(1)) {
      take();
      cleanups.push(conns.attachStatusListeners(node, client));
    }
    assert.deepStrictEqual(counts(client), withOne, "12 nodes add no listeners beyond 1 node");
    assert.strictEqual(client.getMaxListeners(), 10, "the default limit is not raised");
    await ready(client);
    for (const node of nodes) {
      assert.strictEqual(node.statuses.at(-1).text, "connected");
    }
    cleanups.forEach((c) => c());
    assert.deepStrictEqual(counts(client), before, "the last member removes the listeners");
    assert.ok(client.listenerCount("error") > 0, "the registry error listener stays");
  });

  it("gives a node that joins a client its current state at once", async () => {
    // The real client in each state: the joining node gets the state without an event.
    const join = (state, text, fill) => {
      assert.strictEqual(take(), client, "the joining node gets the shared client");
      const node = fakeNode("j-" + state);
      const cleanup = conns.attachStatusListeners(node, client);
      assert.strictEqual(client.status, state);
      assert.deepStrictEqual(node.statuses, [{ fill, shape: "ring", text }], state);
      cleanup();
    };
    join("connecting", "connecting", "yellow");
    await ready(client);
    const reconnecting = on(client, "reconnecting", { signal: AbortSignal.timeout(5000) });
    client.disconnect(true);
    for await (const _ of reconnecting) {
      join("reconnecting", "reconnecting", "yellow");
      break;
    }
    await ready(client);
    const ended = on(client, "end", { signal: AbortSignal.timeout(5000) });
    client.disconnect();
    for await (const _ of ended) {
      join("end", "disconnected", "red");
      break;
    }
  });

  it("gives a node that joins a ready client its status and onReady at once", async () => {
    const first = fakeNode("a");
    const cleanupA = conns.attachStatusListeners(first, client);
    await ready(client);
    const late = fakeNode("b");
    let readyCalls = 0;
    take();
    const cleanupB = conns.attachStatusListeners(late, client, () => readyCalls++);
    assert.strictEqual(readyCalls, 1, "onReady runs when a node joins a ready client");
    assert.strictEqual(late.statuses.length, 0, "onReady replaces the default status");
    first.statuses.length = 0;
    // A reconnect reaches every member: "connected" for the default, onReady otherwise.
    await reconnect(client);
    assert.strictEqual(readyCalls, 2);
    assert.strictEqual(first.statuses.at(-1).text, "connected");
    cleanupA();
    cleanupB();
  });

  it("stops status updates to a node after its cleanup", async () => {
    const stays = fakeNode("a");
    const leaves = fakeNode("b");
    take();
    const cleanupA = conns.attachStatusListeners(stays, client);
    const cleanupB = conns.attachStatusListeners(leaves, client);
    await ready(client);
    cleanupB();
    const seen = leaves.statuses.length;
    await reconnect(client);
    assert.strictEqual(leaves.statuses.length, seen, "no status after cleanup");
    assert.strictEqual(stays.statuses.at(-1).text, "connected");
    cleanupA();
  });

  it("ignores a stale cleanup of a node that was attached again", async () => {
    const keeper = fakeNode("keeper");
    const node = fakeNode("n");
    take();
    take();
    const cleanupKeeper = conns.attachStatusListeners(keeper, client);
    const stale = conns.attachStatusListeners(node, client);
    stale();
    const current = conns.attachStatusListeners(node, client);
    stale();
    await ready(client);
    node.statuses.length = 0;
    await reconnect(client);
    assert.strictEqual(node.statuses.at(-1).text, "connected", "the new registration stays");
    current();
    cleanupKeeper();
  });

  it("does not run onReady twice for a node that leaves and joins during a ready event", async () => {
    let calls = 0;
    let rejoin = false;
    let cleanupB;
    const a = fakeNode("a");
    const b = fakeNode("b");
    take();
    await ready(client);
    // a runs first on "ready" and moves b out and back in, as a redeploy can.
    const cleanupA = conns.attachStatusListeners(a, client, () => {
      if (!rejoin) return;
      rejoin = false;
      cleanupB();
      cleanupB = conns.attachStatusListeners(b, client, () => calls++);
    });
    cleanupB = conns.attachStatusListeners(b, client, () => calls++);
    calls = 0;
    rejoin = true;
    await reconnect(client);
    assert.strictEqual(calls, 1, "the new registration gets onReady once (at join)");
    cleanupA();
    cleanupB();
  });
});

describe("buildClusterClient identity DNS (the AWS MemoryDB preset)", () => {
  const HOST = "clustercfg.example.local";
  const build = (nodes) => buildClusterClient(nodes, { lazyConnect: true });

  it("keeps the hostname, drops the strategy from startup nodes and enables TLS", async () => {
    const client = build([{ host: HOST, port: 6379, dnsLookupStrategy: "identity" }]);
    try {
      const lookup = promisify(client.options.dnsLookup);
      assert.strictEqual(await lookup(HOST), HOST);
      assert.deepStrictEqual(client.startupNodes, [{ host: HOST, port: 6379 }]);
      assert.deepStrictEqual(client.options.redisOptions.tls, {});
    } finally {
      client.disconnect();
    }
  });

  it("keeps a tls setting a startup node gives", () => {
    const client = build([{ host: HOST, port: 6379, dnsLookupStrategy: "identity", tls: false }]);
    try {
      assert.strictEqual(client.options.redisOptions.tls, false);
    } finally {
      client.disconnect();
    }
  });

  it("does nothing special without the identity strategy", () => {
    const client = build([{ host: HOST, port: 6379 }]);
    try {
      assert.ok(!client.options.redisOptions?.tls);
    } finally {
      client.disconnect();
    }
  });
});
