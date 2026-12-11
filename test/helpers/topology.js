"use strict";

// Batch helpers for the topology specs (cluster, Sentinel, Unix socket, MemoryDB, ...) on the
// real Node-RED harness (test/helpers/node-red.js). A case is one inject -> node -> check ->
// debug chain with a Catch node on the same debug sink, so one deploy holds many cases and
// every outcome is one debug record: { payload: { ok, detail } } from the check, or
// { error: { message } } from the Catch node.
//
// Case: { id, command, topic, payload, check, error, node }
//   command + topic + payload: a redis-command node. `node` replaces the node definition
//   (for example a redis-lua-script), `check` is the body of an in-flow check (see PRELUDE),
//   `error` is a RegExp the Catch node's message must match instead.
const assert = require("node:assert/strict");
const { catchNode, check, debug, flow, inject } = require("./flows");

// Exact comparison helpers for in-flow checks. deepStrictEqual against a literal fails across
// the Function node's VM realm, so compare element by element.
const PRELUDE = `const same = (a, e) => {
  assert.ok(Array.isArray(a), "expected an array, got " + JSON.stringify(a));
  assert.equal(a.length, e.length);
  e.forEach((v, i) => assert.equal(a[i], v));
};
const members = (a, e) => same([...a].sort(), [...e].sort());
`;

function chain(c, server) {
  const node = c.node
    ? { id: `c-${c.id}`, server, wires: [[`k-${c.id}`]], ...c.node }
    : {
        id: `c-${c.id}`,
        type: "redis-command",
        server,
        command: c.command,
        name: c.command,
        topic: "",
        params: "[]",
        wires: [[`k-${c.id}`]],
      };
  return [
    inject(`i-${c.id}`, c.payload, [`c-${c.id}`], c.topic),
    node,
    check(`k-${c.id}`, PRELUDE + (c.check ?? ""), [`d-${c.id}`]),
    catchNode(`x-${c.id}`, [`c-${c.id}`], [`d-${c.id}`]),
    debug(`d-${c.id}`),
  ];
}

// The flow for a config node and its cases; `extra` nodes (arrays of nodes) are added as they are.
function caseFlow(config, cases, ...extra) {
  return [config, ...flow(...cases.map((c) => chain(c, config.id)), ...extra)];
}

function verdict(c, msg) {
  if (c.error) {
    assert.match(
      msg.error?.message ?? `no error, got ${JSON.stringify(msg.payload)}`,
      c.error,
      c.id
    );
  } else {
    assert.ok(
      msg.payload?.ok === true,
      `${c.id}: ${msg.payload?.detail ?? msg.error?.message ?? JSON.stringify(msg)}`
    );
  }
}

const outcome = async (nr, id, after) =>
  (await nr.waitFor("debug", (d) => d.id === `d-${id}`, { after })).data.msg;

// Cases that depend on each other (MULTI ... EXEC, write then read): one at a time, in order.
async function runSequence(nr, cases) {
  for (const c of cases) {
    const after = nr.mark();
    await nr.inject(`i-${c.id}`);
    verdict(c, await outcome(nr, c.id, after));
  }
}

// Independent cases: inject all, then read each outcome from the recorded history.
async function runBatch(nr, cases) {
  const after = nr.mark();
  for (const c of cases) {
    await nr.inject(`i-${c.id}`);
  }
  for (const c of cases) {
    verdict(c, await outcome(nr, c.id, after));
  }
}

// The message of one case (for results that need a comparison outside the flow).
async function runOne(nr, c) {
  const after = nr.mark();
  await nr.inject(`i-${c.id}`);
  return outcome(nr, c.id, after);
}

// Status of the case node `id` (for example a Lua node's "library loaded").
const statusOf = (nr, id, text, options) =>
  nr.waitFor("status", (d, rec) => rec.id === `c-${id}` && d.text === text, options);

// redis-in SUBSCRIBE and BLPOP plus a redis-out PUBLISH. The list item is pushed before the
// deploy, so the BLPOP read finds it at once; the publish waits for the "subscribed" status.
async function runPubsubBlocking(nr, config, { channel, listKey, push }) {
  const readNode = (id, extra) => ({
    id,
    type: "redis-in",
    server: config.id,
    obj: false,
    timeout: 0,
    groupname: "",
    consumername: "",
    wires: [[`d-${id}`]],
    ...extra,
  });
  await push();
  await nr.deploy([
    config,
    ...flow(
      readNode("sub", { command: "subscribe", topic: channel }),
      debug("d-sub"),
      readNode("pop", { command: "blpop", topic: listKey, timeout: 2 }),
      debug("d-pop"),
      inject("i-pub", "hello", ["pub-out"]),
      {
        id: "pub-out",
        type: "redis-out",
        server: config.id,
        command: "publish",
        topic: channel,
        obj: false,
        wires: [],
      }
    ),
  ]);
  await nr.waitFor("status", (d, rec) => rec.id === "sub" && d.text === "subscribed");
  const after = nr.mark();
  await nr.inject("i-pub");
  const received = (await nr.waitFor("debug", (d) => d.id === "d-sub", { after })).data.msg;
  assert.equal(received.topic, channel);
  assert.equal(received.payload, "hello");
  const popped = (await nr.waitFor("debug", (d) => d.id === "d-pop")).data.msg;
  assert.equal(popped.topic, listKey);
  assert.equal(popped.payload, "queued");
}

module.exports = {
  PRELUDE,
  caseFlow,
  runBatch,
  runOne,
  runPubsubBlocking,
  runSequence,
  statusOf,
};
