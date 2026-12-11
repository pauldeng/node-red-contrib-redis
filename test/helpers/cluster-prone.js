"use strict";

// One case per routing class for the topology specs (cluster, Sentinel, MemoryDB): single key,
// multi-key in one slot, multi-key across slots (an error), streams, blocking commands,
// transactions and Lua. They run through redis-command (see ./topology.js); the node passes its
// arguments to ioredis, which routes by key, so one command per class proves the routing. Keys
// share a {tag} so they hash to one slot, except the cross-slot case.
const j = JSON.stringify;

function routingKeys(prefix) {
  const k = (name) => `${prefix}{prone}:${name}`;
  return {
    one: k("one"),
    two: k("two"),
    streamA: k("stream-a"),
    streamB: k("stream-b"),
    listA: k("list-a"),
    listB: k("list-b"),
    txA: k("tx-a"),
    txB: k("tx-b"),
    luaA: k("lua-a"),
    luaB: k("lua-b"),
    slotA: `${prefix}{slot-a}:one`,
    slotB: `${prefix}{slot-b}:two`,
  };
}

const equal = (v) => `assert.equal(msg.payload, ${j(v)});`;

// `transaction` adds WATCH/MULTI/EXEC through the shared connection (not for Cluster).
// `scriptSha` is a script loaded on every primary beforehand.
function routingClasses(prefix, { scriptSha, transaction = false } = {}) {
  const k = routingKeys(prefix);
  const streams = `members(msg.payload.map((s) => s[0]), [${j(k.streamA)}, ${j(k.streamB)}]);`;
  const classes = {
    "single-key commands": [
      { id: "set", command: "SET", topic: k.one, payload: "1", check: equal("OK") },
      { id: "get", command: "GET", topic: k.one, check: equal("1") },
    ],
    "multi-key commands in one slot": [
      { id: "mset", command: "MSET", payload: [k.one, "1", k.two, "2"], check: equal("OK") },
      {
        id: "mget",
        command: "MGET",
        payload: [k.one, k.two],
        check: `same(msg.payload, ["1", "2"]);`,
      },
    ],
    streams: [
      { id: "xadd-a", command: "XADD", payload: [k.streamA, "*", "field", "a"] },
      { id: "xadd-b", command: "XADD", payload: [k.streamB, "*", "field", "b"] },
      {
        id: "xread",
        command: "XREAD",
        payload: ["COUNT", "2", "STREAMS", k.streamA, k.streamB, "0-0", "0-0"],
        check: streams,
      },
      {
        id: "xgroup-a",
        command: "XGROUP",
        payload: ["CREATE", k.streamA, "cg", "0"],
        check: equal("OK"),
      },
      {
        id: "xgroup-b",
        command: "XGROUP",
        payload: ["CREATE", k.streamB, "cg", "0"],
        check: equal("OK"),
      },
      {
        id: "xreadgroup",
        command: "XREADGROUP",
        payload: ["GROUP", "cg", "c", "COUNT", "2", "STREAMS", k.streamA, k.streamB, ">", ">"],
        check: streams,
      },
    ],
    "blocking commands": [
      { id: "lpush-a", command: "LPUSH", topic: k.listA, payload: "a-left" },
      { id: "lpush-b", command: "LPUSH", topic: k.listB, payload: "b-left" },
      {
        id: "blpop",
        command: "BLPOP",
        payload: [k.listA, k.listB, "1"],
        check: `same(msg.payload, [${j(k.listA)}, "a-left"]);`,
      },
    ],
    "Lua scripts": [
      {
        id: "eval",
        command: "EVAL",
        payload: [
          "redis.call('SET', KEYS[1], ARGV[1]); redis.call('SET', KEYS[2], ARGV[1]); return {redis.call('GET', KEYS[1]), redis.call('GET', KEYS[2])}",
          "2",
          k.luaA,
          k.luaB,
          "eval-value",
        ],
        check: `same(msg.payload, ["eval-value", "eval-value"]);`,
      },
    ],
  };
  if (scriptSha) {
    classes["Lua scripts"].push({
      id: "evalsha",
      command: "EVALSHA",
      payload: [scriptSha, "2", k.luaA, k.luaB, "evalsha-value"],
      check: `same(msg.payload, ["evalsha-value", "evalsha-value"]);`,
    });
  }
  if (transaction) {
    classes.transactions = [
      { id: "watch", command: "WATCH", payload: [k.txA, k.txB], check: equal("OK") },
      { id: "multi", command: "MULTI", check: equal("OK") },
      { id: "tx-set-a", command: "SET", topic: k.txA, payload: "x", check: equal("QUEUED") },
      { id: "tx-set-b", command: "SET", topic: k.txB, payload: "y", check: equal("QUEUED") },
      { id: "exec", command: "EXEC", check: `same(msg.payload, ["OK", "OK"]);` },
    ];
  }
  return classes;
}

// Keys of the routing cases that a MemoryDB cleanup must delete one by one.
const routingKeyList = (prefix) => Object.values(routingKeys(prefix));

// The multi-key class again with keys in two slots: the server's CROSSSLOT error must reach a
// Catch node unchanged.
function crossSlotCases(prefix) {
  const k = routingKeys(prefix);
  return [
    {
      id: "crossslot",
      command: "MSET",
      payload: [k.slotA, "1", k.slotB, "2"],
      error: /CROSSSLOT|same slot/i,
    },
    // the key layouts that differ from MSET: keys after STREAMS, and a declared key count
    {
      id: "crossslot-xread",
      command: "XREAD",
      payload: ["STREAMS", k.slotA, k.slotB, "0-0", "0-0"],
      error: /CROSSSLOT|same slot/i,
    },
    {
      id: "crossslot-xreadgroup",
      command: "XREADGROUP",
      payload: ["GROUP", "cg", "c", "STREAMS", k.slotA, k.slotB, ">", ">"],
      error: /CROSSSLOT|same slot/i,
    },
    {
      id: "crossslot-eval",
      command: "EVAL",
      payload: ["return {KEYS[1], KEYS[2]}", "2", k.slotA, k.slotB],
      error: /CROSSSLOT|same slot/i,
    },
  ];
}

// PING and ACL WHOAMI prove the authenticated connection of the deployment.
function authCases(username) {
  return [
    { id: "ping", command: "PING", check: equal("PONG") },
    { id: "whoami", command: "ACL", payload: ["WHOAMI"], check: equal(username) },
  ];
}

module.exports = { authCases, crossSlotCases, routingClasses, routingKeyList, routingKeys };
