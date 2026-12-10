"use strict";

// Flow builders for the real Node-RED harness (test/helpers/node-red.js).
// Node-RED treats a node without x/y as a config node, and a Catch node needs a tab, so flow()
// puts every flow node on one tab with x/y. Config nodes (redis-config) stay at top level.

const TAB = "tab";

function flow(...nodes) {
  return [
    { id: TAB, type: "tab", label: "test" },
    ...nodes
      .flat()
      .map((node) => (node.type === "redis-config" ? node : { x: 100, y: 100, z: TAB, ...node })),
  ];
}

// complete: "true" sends the whole msg; the harness decodes it from the /comms JSON text.
function debug(id) {
  return { id, type: "debug", active: true, tosidebar: true, complete: "true", wires: [] };
}

// Injects msg.payload (any JSON value; undefined sends no payload) and optional msg.topic.
function inject(id, payload, wires, topic) {
  const props = [];
  if (payload !== undefined) {
    props.push({ p: "payload", v: JSON.stringify(payload), vt: "json" });
  }
  if (topic !== undefined) {
    props.push({ p: "topic", v: String(topic), vt: "str" });
  }
  return { id, type: "inject", props, once: false, wires: [wires] };
}

function catchNode(id, scope, wires) {
  return { id, type: "catch", scope, uncaught: false, wires: [wires] };
}

function complete(id, scope, wires) {
  return { id, type: "complete", scope, wires: [wires] };
}

// A Function node that runs `body` with `assert` (node:assert/strict) and `msg`, then sends
// { ok: true } or { ok: false, detail } on. Exact reply shapes are checked here, inside the
// runtime, because the Debug node re-encodes values. deepStrictEqual against a literal fails
// across the Function node's VM realm: compare element by element.
function check(id, body, wires) {
  return {
    id,
    type: "function",
    outputs: 1,
    libs: [{ var: "assert", module: "node:assert/strict" }],
    func: `try {\n${body}\nreturn { payload: { ok: true } };\n} catch (err) {\nreturn { payload: { ok: false, detail: err.message } };\n}`,
    wires: [wires],
  };
}

module.exports = { catchNode, check, complete, debug, flow, inject };
