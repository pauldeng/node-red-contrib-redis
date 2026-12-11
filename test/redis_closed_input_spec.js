"use strict";
// An input that reaches a node after its close has started (a message that was already routed)
// must do nothing: no Redis command, no send, and no done(), because done() would still
// trigger a Catch or Complete node. Node-RED itself never routes input to a stopped node, so
// this spec calls the registered handlers directly, on the real redis.js and a real Redis.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, on } = require("node:events");
const { redisOptions } = require("./helpers/deployment");

function loadRedisJs() {
  const types = {};
  const configs = {};
  const RED = {
    nodes: {
      createNode(node, config) {
        Object.setPrototypeOf(node, EventEmitter.prototype);
        EventEmitter.call(node);
        Object.assign(node, { id: config.id, status() {}, error() {}, warn() {}, log() {} });
      },
      registerType(name, ctor) {
        types[name] = ctor;
      },
      getNode: (id) => configs[id],
    },
    httpAdmin: { post() {} },
    auth: { needsPermission: () => () => {} },
    util: { getSetting() {} },
    settings: {},
    log: { warn() {} },
  };
  require("../redis.js")(RED);
  return { types, configs };
}

describe("input after close starts", () => {
  // Each input would call done(err) before any Redis call if the entry guard were missing.
  const rows = [
    ["redis-command", { command: "SET", topic: "t4:closed:cmd", params: "{not json" }],
    ["redis-out", { command: "set", topic: "", obj: false }],
    ["redis-lua-script", { mode: "script", func: "return 1", keyval: 1 }],
  ];
  for (const [type, config] of rows) {
    it(`${type} neither sends nor calls done()`, { timeout: 15_000 }, async () => {
      const { types, configs } = loadRedisJs();
      configs.cfg = { id: "cfg", name: "cfg", options: redisOptions(), cluster: false };
      const node = new types[type]({ id: `n-${type}`, server: "cfg", ...config });
      const calls = [];
      const closeEvents = new EventEmitter();
      const closed = on(closeEvents, "closed", { signal: AbortSignal.timeout(10_000) });
      // The close handler sets its flag before its first await, so the node is closed now.
      node.listeners("close")[0].call(node, () => closeEvents.emit("closed"));
      await node.listeners("input")[0].call(
        node,
        {},
        () => calls.push("send"),
        (err) => calls.push(err ? "done-error" : "done")
      );
      for await (const _ of closed) {
        break;
      }
      assert.deepEqual(calls, []);
    });
  }
});
