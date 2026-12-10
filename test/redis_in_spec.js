"use strict";
const helper = require("node-red-node-test-helper");
const { describe, it, beforeEach, afterEach } = require("node:test");
const redisNode = require("../redis.js");
const { cleanupKeys } = require("./helpers/cleanup");
const { directRedis, redisConfigNode } = require("./helpers/deployment");
const {
  waitForBlockedCommand,
  waitForSubscription: waitForRedisSubscription,
} = require("./helpers/wait");
const Redis = require("ioredis");
const { EventEmitter, on, once } = require("node:events");
const { setImmediate: yieldToLoop } = require("node:timers/promises");

helper.init(require.resolve("node-red"));

const CONFIG = redisConfigNode("config1", "Local");

function direct() {
  return directRedis();
}

function triggerWhenReady(ready, action, done) {
  (async () => {
    try {
      await ready;
      await action();
    } catch (err) {
      done(err);
    }
  })();
}

// Resolves the first time node.status() is called with a matching fill/text — used to
// observe the node entering its "retrying" backoff state instead of guessing a fixed delay.
function waitForStatus(node, predicate, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer =
      timeoutMs === undefined
        ? null
        : setTimeout(() => {
            node.removeListener("call:status", listener);
            reject(new Error("waitForStatus timed out after " + timeoutMs + "ms"));
          }, timeoutMs);
    function listener(call) {
      const status = call.args[0];
      if (status && predicate(status)) {
        if (timer) {
          clearTimeout(timer);
        }
        node.removeListener("call:status", listener);
        resolve(status);
      }
    }
    node.on("call:status", listener);
  });
}

function makeInFlow(command, topic, obj, extra = {}) {
  return [
    CONFIG,
    {
      id: "in",
      type: "redis-in",
      server: "config1",
      command,
      topic,
      obj,
      timeout: extra.timeout !== undefined ? extra.timeout : 1,
      groupname: extra.groupname || "",
      consumername: extra.consumername || "",
      wires: [["h"]],
    },
    { id: "h", type: "helper" },
  ];
}

describe("redis-in node", () => {
  beforeEach(function (t, done) {
    helper.startServer(done);
  });

  afterEach((t, done) => {
    helper
      .unload()
      .then(() =>
        helper.stopServer(() => cleanupKeys("test:in:*", () => cleanupKeys("testinxrg*", done)))
      );
  });

  // ── blpop ──────────────────────────────────────────────────────────────

  it("blpop — emits raw string payload with key as topic", { timeout: 8000 }, function (t, done) {
    helper.load(redisNode, makeInFlow("blpop", "test:in:blpop", false), function () {
      const h = helper.getNode("h");
      const c = direct();

      h.on("input", function (msg) {
        c.disconnect();
        try {
          msg.topic.should.equal("test:in:blpop");
          msg.payload.should.equal("hello");
          done();
        } catch (e) {
          done(e);
        }
      });

      triggerWhenReady(
        waitForBlockedCommand(c, "blpop"),
        () => c.rpush("test:in:blpop", "hello"),
        done
      );
    });
  });

  it("blpop — parses JSON payload when obj is true", { timeout: 8000 }, function (t, done) {
    helper.load(redisNode, makeInFlow("blpop", "test:in:blpop:json", true), function () {
      const h = helper.getNode("h");
      const c = direct();

      h.on("input", function (msg) {
        c.disconnect();
        try {
          msg.payload.should.be.an.Object();
          msg.payload.k.should.equal("v");
          done();
        } catch (e) {
          done(e);
        }
      });

      triggerWhenReady(
        waitForBlockedCommand(c, "blpop"),
        () => c.rpush("test:in:blpop:json", JSON.stringify({ k: "v" })),
        done
      );
    });
  });

  it(
    "blpop — falls back to raw string for invalid JSON when obj is true",
    { timeout: 8000 },
    function (t, done) {
      helper.load(redisNode, makeInFlow("blpop", "test:in:blpop:fallback", true), function () {
        const h = helper.getNode("h");
        const c = direct();

        h.on("input", function (msg) {
          c.disconnect();
          try {
            msg.payload.should.equal("not-json");
            done();
          } catch (e) {
            done(e);
          }
        });

        triggerWhenReady(
          waitForBlockedCommand(c, "blpop"),
          () => c.rpush("test:in:blpop:fallback", "not-json"),
          done
        );
      });
    }
  );

  it(
    "blpop — topic in output reflects actual Redis key, not msg.topic",
    { timeout: 8000 },
    function (t, done) {
      helper.load(redisNode, makeInFlow("blpop", "test:in:blpop:key", false), function () {
        const h = helper.getNode("h");
        const c = direct();

        h.on("input", function (msg) {
          c.disconnect();
          try {
            msg.topic.should.equal("test:in:blpop:key");
            done();
          } catch (e) {
            done(e);
          }
        });

        triggerWhenReady(
          waitForBlockedCommand(c, "blpop"),
          () => c.rpush("test:in:blpop:key", "data"),
          done
        );
      });
    }
  );

  // ── brpop ──────────────────────────────────────────────────────────────

  it(
    "brpop — emits raw string payload popped from right of list",
    { timeout: 8000 },
    function (t, done) {
      helper.load(redisNode, makeInFlow("brpop", "test:in:brpop", false), function () {
        const h = helper.getNode("h");
        const c = direct();

        h.on("input", function (msg) {
          c.disconnect();
          try {
            msg.topic.should.equal("test:in:brpop");
            msg.payload.should.equal("world");
            done();
          } catch (e) {
            done(e);
          }
        });

        // lpush so the element is at right (brpop pops from right)
        triggerWhenReady(
          waitForBlockedCommand(c, "brpop"),
          () => c.lpush("test:in:brpop", "world"),
          done
        );
      });
    }
  );

  it("brpop — parses JSON payload when obj is true", { timeout: 8000 }, function (t, done) {
    helper.load(redisNode, makeInFlow("brpop", "test:in:brpop:json", true), function () {
      const h = helper.getNode("h");
      const c = direct();

      h.on("input", function (msg) {
        c.disconnect();
        try {
          msg.payload.n.should.equal(42);
          done();
        } catch (e) {
          done(e);
        }
      });

      triggerWhenReady(
        waitForBlockedCommand(c, "brpop"),
        () => c.lpush("test:in:brpop:json", JSON.stringify({ n: 42 })),
        done
      );
    });
  });

  it("brpop — multiple messages received in order", { timeout: 8000 }, function (t, done) {
    helper.load(redisNode, makeInFlow("brpop", "test:in:brpop:multi", false), function () {
      const h = helper.getNode("h");
      const c = direct();
      const received = [];

      h.on("input", function (msg) {
        received.push(msg.payload);
        if (received.length === 2) {
          c.disconnect();
          try {
            // brpop pops from right, lpush pushes to left so rightmost is "a"
            received[0].should.equal("a");
            received[1].should.equal("b");
            done();
          } catch (e) {
            done(e);
          }
        }
      });

      triggerWhenReady(
        waitForBlockedCommand(c, "brpop"),
        async () => {
          await c.rpush("test:in:brpop:multi", "a");
          await c.rpush("test:in:brpop:multi", "b");
        },
        done
      );
    });
  });

  // ── subscribe ──────────────────────────────────────────────────────────

  it("subscribe — emits message published to the channel", { timeout: 8000 }, function (t, done) {
    helper.load(
      redisNode,
      makeInFlow("subscribe", "test:in:subscribe:ch", false, { timeout: 0 }),
      function () {
        const h = helper.getNode("h");
        const c = direct();

        h.on("input", function (msg) {
          c.disconnect();
          try {
            msg.topic.should.equal("test:in:subscribe:ch");
            msg.payload.should.equal("hello sub");
            done();
          } catch (e) {
            done(e);
          }
        });

        triggerWhenReady(
          waitForRedisSubscription(c, "test:in:subscribe:ch"),
          () => c.publish("test:in:subscribe:ch", "hello sub"),
          done
        );
      }
    );
  });

  it("subscribe — parses JSON payload when obj is true", { timeout: 8000 }, function (t, done) {
    helper.load(
      redisNode,
      makeInFlow("subscribe", "test:in:subscribe:json", true, { timeout: 0 }),
      function () {
        const h = helper.getNode("h");
        const c = direct();

        h.on("input", function (msg) {
          c.disconnect();
          try {
            msg.payload.should.be.an.Object();
            msg.payload.x.should.equal(1);
            done();
          } catch (e) {
            done(e);
          }
        });

        triggerWhenReady(
          waitForRedisSubscription(c, "test:in:subscribe:json"),
          () => c.publish("test:in:subscribe:json", JSON.stringify({ x: 1 })),
          done
        );
      }
    );
  });

  it(
    "subscribe — falls back to raw string for invalid JSON when obj is true",
    { timeout: 8000 },
    function (t, done) {
      helper.load(
        redisNode,
        makeInFlow("subscribe", "test:in:subscribe:fallback", true, { timeout: 0 }),
        function () {
          const h = helper.getNode("h");
          const c = direct();

          h.on("input", function (msg) {
            c.disconnect();
            try {
              msg.payload.should.equal("plain-text");
              done();
            } catch (e) {
              done(e);
            }
          });

          triggerWhenReady(
            waitForRedisSubscription(c, "test:in:subscribe:fallback"),
            () => c.publish("test:in:subscribe:fallback", "plain-text"),
            done
          );
        }
      );
    }
  );

  it(
    "subscribe — receives multiple messages on same channel",
    { timeout: 8000 },
    function (t, done) {
      helper.load(
        redisNode,
        makeInFlow("subscribe", "test:in:subscribe:multi", false, { timeout: 0 }),
        function () {
          const h = helper.getNode("h");
          const c = direct();
          const received = [];

          h.on("input", function (msg) {
            received.push(msg.payload);
            if (received.length === 3) {
              c.disconnect();
              try {
                received.should.eql(["msg1", "msg2", "msg3"]);
                done();
              } catch (e) {
                done(e);
              }
            }
          });

          triggerWhenReady(
            waitForRedisSubscription(c, "test:in:subscribe:multi"),
            async () => {
              await c.publish("test:in:subscribe:multi", "msg1");
              await c.publish("test:in:subscribe:multi", "msg2");
              await c.publish("test:in:subscribe:multi", "msg3");
            },
            done
          );
        }
      );
    }
  );

  // ── psubscribe ─────────────────────────────────────────────────────────

  it(
    "psubscribe — emits msg.pattern and msg.topic for matching channels",
    { timeout: 8000 },
    function (t, done) {
      helper.load(
        redisNode,
        makeInFlow("psubscribe", "test:in:ps:*", false, { timeout: 0 }),
        function () {
          const h = helper.getNode("h");
          const c = direct();

          h.on("input", function (msg) {
            c.disconnect();
            try {
              msg.pattern.should.equal("test:in:ps:*");
              msg.topic.should.equal("test:in:ps:news");
              msg.payload.should.equal("event");
              done();
            } catch (e) {
              done(e);
            }
          });

          triggerWhenReady(
            waitForRedisSubscription(c, "test:in:ps:*", true),
            () => c.publish("test:in:ps:news", "event"),
            done
          );
        }
      );
    }
  );

  // ── subscribe/psubscribe failure surfacing ─────────────────────────────

  // SUBSCRIBE/PSUBSCRIBE can be refused at subscribe time while the socket itself stays
  // healthy — an ACL user without pubsub access is the reachable case. The failure must be
  // reported rather than leaving the node green and permanently silent.
  const NOSUB_USER = "nrcr_nosub";
  const NOSUB_PASS = "nosub-pass";

  async function withAclUserDeniedPubsub(run) {
    const admin = direct();
    await admin.acl(
      "SETUSER",
      NOSUB_USER,
      "on",
      ">" + NOSUB_PASS,
      "~*",
      "&*",
      "+@all",
      "-subscribe",
      "-psubscribe"
    );
    admin.disconnect();
    try {
      await run();
    } finally {
      const cleanup = direct();
      await cleanup.acl("DELUSER", NOSUB_USER);
      cleanup.disconnect();
    }
  }

  function deniedPubsubFlow(command, topic) {
    return [
      redisConfigNode("config-nosub", "NoSub", {
        username: NOSUB_USER,
        password: NOSUB_PASS,
      }),
      {
        id: "in",
        type: "redis-in",
        server: "config-nosub",
        command,
        topic,
        obj: false,
        timeout: 0,
        groupname: "",
        consumername: "",
        wires: [["h"]],
      },
      { id: "h", type: "helper" },
    ];
  }

  it(
    "subscribe — reports a refused SUBSCRIBE instead of reporting connected",
    { timeout: 8000 },
    async function () {
      await withAclUserDeniedPubsub(async function () {
        await helper.load(redisNode, deniedPubsubFlow("subscribe", "test:in:subscribe:denied"));
        const node = helper.getNode("in");
        const reported = new Promise((resolve) => {
          node.on("call:error", (call) => resolve(String(call.args[0])));
        });
        const red = waitForStatus(node, (status) => status.fill === "red");

        (await reported).should.match(/NOPERM/i);
        (await red).text.should.match(/subscribe/i);
      });
    }
  );

  it(
    "psubscribe — reports a refused PSUBSCRIBE instead of reporting connected",
    { timeout: 8000 },
    async function () {
      await withAclUserDeniedPubsub(async function () {
        await helper.load(redisNode, deniedPubsubFlow("psubscribe", "test:in:psdenied:*"));
        const node = helper.getNode("in");
        const reported = new Promise((resolve) => {
          node.on("call:error", (call) => resolve(String(call.args[0])));
        });
        const red = waitForStatus(node, (status) => status.fill === "red");

        (await reported).should.match(/NOPERM/i);
        (await red).text.should.match(/subscribe/i);
      });
    }
  );

  // ── initial subscribe with enableOfflineQueue: false ────────────────────

  // RedisIn calls SUBSCRIBE/PSUBSCRIBE synchronously right after getConn(), before the
  // client's status reaches "ready". The default enableOfflineQueue:true queues that command
  // until ready, but a user-configured enableOfflineQueue:false rejects it immediately because
  // the socket isn't writable yet. Cover both eager and lazy connection startup so the ready
  // gate cannot leave a lazy client waiting forever.
  function offlineQueueFlow(command, topic, lazyConnect) {
    return [
      redisConfigNode("config-offlineq", "OfflineQueue", {
        enableOfflineQueue: false,
        lazyConnect,
      }),
      {
        id: "in",
        type: "redis-in",
        server: "config-offlineq",
        command,
        topic,
        obj: false,
        timeout: 0,
        groupname: "",
        consumername: "",
        wires: [["h"]],
      },
      { id: "h", type: "helper" },
    ];
  }

  async function waitForSubscription(client, command, topic, timeoutMs = 2000) {
    const started = Date.now();
    for (;;) {
      const count =
        command === "subscribe"
          ? Number((await client.pubsub("NUMSUB", topic))[1])
          : Number(await client.pubsub("NUMPAT"));
      if (count > 0) {
        return;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(command + " was not registered within " + timeoutMs + "ms");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  [false, true].forEach((lazyConnect) => {
    [
      {
        command: "subscribe",
        topic: "test:in:subscribe:offlineq",
        publishTopic: "test:in:subscribe:offlineq",
      },
      {
        command: "psubscribe",
        topic: "test:in:psubscribe:offlineq:*",
        publishTopic: "test:in:psubscribe:offlineq:one",
      },
    ].forEach(({ command, topic, publishTopic }) => {
      it(
        `${command} — receives messages with enableOfflineQueue:false and lazyConnect:${lazyConnect}`,
        { timeout: 8000 },
        async function () {
          await new Promise((resolve, reject) => {
            helper.load(redisNode, offlineQueueFlow(command, topic, lazyConnect), (err) =>
              err ? reject(err) : resolve()
            );
          });

          const h = helper.getNode("h");
          const c = direct();
          try {
            await waitForSubscription(c, command, topic);
            const received = new Promise((resolve, reject) => {
              const timer = setTimeout(
                () => reject(new Error("Timed out waiting for " + command + " message")),
                2000
              );
              h.once("input", (msg) => {
                clearTimeout(timer);
                resolve(msg);
              });
            });

            await c.publish(publishTopic, "hello offlineq");
            const msg = await received;
            msg.topic.should.equal(publishTopic);
            msg.payload.should.equal("hello offlineq");
            if (command === "psubscribe") {
              msg.pattern.should.equal(topic);
            }
          } finally {
            c.disconnect();
          }
        }
      );
    });
  });

  it(
    "psubscribe — receives messages from multiple matching channels",
    { timeout: 8000 },
    function (t, done) {
      helper.load(
        redisNode,
        makeInFlow("psubscribe", "test:in:psmulti:*", false, { timeout: 0 }),
        function () {
          const h = helper.getNode("h");
          const c = direct();
          const topics = [];

          h.on("input", function (msg) {
            topics.push(msg.topic);
            if (topics.length === 2) {
              c.disconnect();
              try {
                topics.sort().should.eql(["test:in:psmulti:alpha", "test:in:psmulti:beta"]);
                done();
              } catch (e) {
                done(e);
              }
            }
          });

          setTimeout(() => {
            c.publish("test:in:psmulti:alpha", "1");
            c.publish("test:in:psmulti:beta", "2");
          }, 300);
        }
      );
    }
  );

  it("psubscribe — parses JSON payload when obj is true", { timeout: 8000 }, function (t, done) {
    helper.load(
      redisNode,
      makeInFlow("psubscribe", "test:in:psjson:*", true, { timeout: 0 }),
      function () {
        const h = helper.getNode("h");
        const c = direct();

        h.on("input", function (msg) {
          c.disconnect();
          try {
            msg.payload.should.be.an.Object();
            msg.payload.type.should.equal("psubscribe");
            done();
          } catch (e) {
            done(e);
          }
        });

        setTimeout(
          () => c.publish("test:in:psjson:ch1", JSON.stringify({ type: "psubscribe" })),
          300
        );
      }
    );
  });

  // ── xreadgroup ─────────────────────────────────────────────────────────

  it(
    "xreadgroup — receives stream message as field object when obj is true",
    { timeout: 8000 },
    function (t, done) {
      const STREAM = "testinxrg";
      const GROUP = "grp";
      const c = direct();

      c.xgroup("CREATE", STREAM, GROUP, "0", "MKSTREAM")
        .then(() => c.xadd(STREAM, "*", "field1", "val1", "field2", "val2"))
        .then(() => {
          helper.load(
            redisNode,
            makeInFlow("xreadgroup", `${STREAM}:>`, true, {
              timeout: 0,
              groupname: GROUP,
              consumername: "consumer-1",
            }),
            function () {
              const h = helper.getNode("h");

              h.on("input", function (msg) {
                c.disconnect();
                try {
                  msg.stream.should.equal(STREAM);
                  msg.messageId.should.be.a.String();
                  msg.payload.should.be.an.Object();
                  msg.payload.field1.should.equal("val1");
                  msg.payload.field2.should.equal("val2");
                  done();
                } catch (e) {
                  done(e);
                }
              });
            }
          );
        })
        .catch(done);
    }
  );

  // The group reply is an array of [stream, entries] pairs under the default legacy mapping but a
  // stream-keyed object under replyMapping "resp3". Both must deliver identical messages.
  for (const mapping of ["legacy", "resp3"]) {
    it(
      `xreadgroup — delivers the same message with replyMapping ${mapping}`,
      { timeout: 8000 },
      async function () {
        const STREAM = "testinxrg:map:" + mapping;
        const GROUP = "grpmap";
        const c = direct();
        try {
          await c.del(STREAM);
          await c.xgroup("CREATE", STREAM, GROUP, "0", "MKSTREAM");
          const flow = makeInFlow("xreadgroup", `${STREAM}:>`, true, {
            timeout: 0,
            groupname: GROUP,
            consumername: "consumer-1",
          });
          if (mapping === "resp3") {
            flow[0] = redisConfigNode("config1", "Local", { replyMapping: "resp3" });
          }
          await helper.load(redisNode, flow);
          const inputs = on(helper.getNode("h"), "input", { signal: AbortSignal.timeout(5000) });
          await c.xadd(STREAM, "*", "field1", "val1", "field2", "val2");
          for await (const [msg] of inputs) {
            msg.stream.should.equal(STREAM);
            msg.messageId.should.be.a.String();
            msg.payload.should.eql({ field1: "val1", field2: "val2" });
            break;
          }
        } finally {
          c.disconnect();
        }
      }
    );
  }

  // A pending entry that XDEL removed comes back with a null body. With obj false, 3.0.0 sent
  // payload null; the resp3 normalization must keep that.
  it(
    "xreadgroup — sends payload null for a deleted pending entry when obj is false",
    { timeout: 8000 },
    async function () {
      const STREAM = "testinxrg:deleted";
      const GROUP = "grpdel";
      const c = direct();
      try {
        await c.del(STREAM);
        await c.xgroup("CREATE", STREAM, GROUP, "0", "MKSTREAM");
        const id = await c.xadd(STREAM, "*", "k", "v");
        await c.xreadgroup("GROUP", GROUP, "consumer-1", "STREAMS", STREAM, ">");
        await c.xdel(STREAM, id);
        await helper.load(
          redisNode,
          makeInFlow("xreadgroup", `${STREAM}:0`, false, {
            timeout: 0,
            groupname: GROUP,
            consumername: "consumer-1",
          })
        );
        const [msg] = await once(helper.getNode("h"), "input", {
          signal: AbortSignal.timeout(5000),
        });
        msg.messageId.should.equal(id);
        (msg.payload === null).should.be.true();
      } finally {
        c.disconnect();
      }
    }
  );

  it(
    "xreadgroup — emits raw flat key-value array when obj is false",
    { timeout: 8000 },
    function (t, done) {
      const STREAM = "testinxrgraw";
      const GROUP = "grpraw";
      const c = direct();

      c.xgroup("CREATE", STREAM, GROUP, "0", "MKSTREAM")
        .then(() => c.xadd(STREAM, "*", "k", "v"))
        .then(() => {
          helper.load(
            redisNode,
            makeInFlow("xreadgroup", `${STREAM}:>`, false, {
              timeout: 0,
              groupname: GROUP,
              consumername: "consumer-1",
            }),
            function () {
              const h = helper.getNode("h");

              h.on("input", function (msg) {
                c.disconnect();
                try {
                  msg.payload.should.be.an.Array();
                  msg.payload[0].should.equal("k");
                  msg.payload[1].should.equal("v");
                  done();
                } catch (e) {
                  done(e);
                }
              });
            }
          );
        })
        .catch(done);
    }
  );

  it(
    "xreadgroup — accepts a stream key containing colons (namespaced key)",
    { timeout: 8000 },
    async function () {
      // Stream IDs (>, $, 0, 123-0) can never contain a colon, so the topic must be
      // split at its FINAL colon, not its first — otherwise a namespaced key like
      // "test:in:xrg:namespaced" is torn apart into the wrong stream/id.
      const STREAM = "test:in:xrg:namespaced";
      const GROUP = "grp-namespaced";
      const c = direct();

      await c.xgroup("CREATE", STREAM, GROUP, "0", "MKSTREAM");
      await c.xadd(STREAM, "*", "field", "value");

      await helper.load(
        redisNode,
        makeInFlow("xreadgroup", `${STREAM}:>`, true, {
          timeout: 0,
          groupname: GROUP,
          consumername: "consumer-1",
        })
      );
      const h = helper.getNode("h");
      const msg = await new Promise((resolve) => h.once("input", resolve));
      c.disconnect();

      msg.stream.should.equal(STREAM);
      msg.payload.field.should.equal("value");
    }
  );

  it(
    "xreadgroup — calls node.error and does not start the loop when Topic has no stream/id separator",
    { timeout: 8000 },
    async function () {
      await helper.load(
        redisNode,
        makeInFlow("xreadgroup", "no-colon-here", true, {
          timeout: 0,
          groupname: "grp",
          consumername: "consumer-1",
        })
      );
      const inNode = helper.getNode("in");
      await new Promise((resolve) => inNode.once("call:error", resolve));

      inNode.error.callCount.should.be.above(0);
      String(inNode.error.firstCall.args[0]).should.match(/stream-key.*:.*id|Topic/i);
    }
  );

  it(
    "xreadgroup — warns with XGROUP CREATE guidance when the consumer group is missing",
    { timeout: 8000 },
    async function () {
      // docs/TROUBLESHOOTING.md tells users to look for this warning, so its text is part of
      // the node's contract rather than an incidental log line.
      const STREAM = "test:in:xrg:nogroup";
      const c = direct();
      await c.del(STREAM);
      await c.xadd(STREAM, "*", "field", "value");
      c.disconnect();

      await helper.load(
        redisNode,
        makeInFlow("xreadgroup", `${STREAM}:>`, true, {
          timeout: 0,
          groupname: "grp-missing",
          consumername: "consumer-1",
        })
      );
      const inNode = helper.getNode("in");
      const warned = new Promise((resolve) =>
        inNode.once("call:warn", (call) => resolve(String(call.args[0])))
      );
      const retrying = waitForStatus(inNode, (status) => status.text === "retrying");

      const warning = await warned;
      warning.should.match(/grp-missing/);
      warning.should.match(/XGROUP CREATE/);
      (await retrying).fill.should.equal("yellow");
    }
  );

  it(
    "xreadgroup — clears retrying status after the consumer group is created",
    { timeout: 8000 },
    async function () {
      // After NOGROUP recovery the loop keeps delivering, but a stale yellow "retrying"
      // status must not stick for the life of the node.
      const STREAM = "test:in:xrg:statusrecover";
      const GROUP = "grp-statusrecover";
      const c = direct();
      await c.del(STREAM);

      await helper.load(
        redisNode,
        makeInFlow("xreadgroup", `${STREAM}:>`, true, {
          timeout: 0,
          groupname: GROUP,
          consumername: "consumer-1",
        })
      );
      const inNode = helper.getNode("in");
      const h = helper.getNode("h");
      await waitForStatus(inNode, (status) => status.text === "retrying");

      // Status is restored before send(), so watch for green before the recovery write.
      const connectedP = waitForStatus(
        inNode,
        (status) => status.fill === "green" && status.text === "connected",
        8000
      );
      const msgP = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no message after XGROUP CREATE")), 8000);
        h.once("input", (m) => {
          clearTimeout(timer);
          resolve(m);
        });
      });

      await c.xgroup("CREATE", STREAM, GROUP, "$", "MKSTREAM");
      await c.xadd(STREAM, "*", "k", "after-recovery");

      const msg = await msgP;
      msg.payload.k.should.equal("after-recovery");
      (await connectedP).fill.should.equal("green");
      c.disconnect();
    }
  );

  // ── bzpopmin ───────────────────────────────────────────────────────────

  it(
    "bzpopmin — emits {member, score} popping the lowest-score element first",
    { timeout: 8000 },
    function (t, done) {
      const c = direct();

      // Pre-populate both members so bzpopmin sees them together and picks the minimum
      Promise.all([
        c.zadd("test:in:bzpopmin", 5, "task-high"),
        c.zadd("test:in:bzpopmin", 1, "task-low"),
      ])
        .then(() => {
          helper.load(redisNode, makeInFlow("bzpopmin", "test:in:bzpopmin", false), function () {
            const h = helper.getNode("h");

            h.on("input", function (msg) {
              c.disconnect();
              try {
                msg.topic.should.equal("test:in:bzpopmin");
                msg.payload.member.should.equal("task-low");
                msg.payload.score.should.equal(1);
                done();
              } catch (e) {
                done(e);
              }
            });
          });
        })
        .catch(done);
    }
  );

  it("bzpopmin — parses JSON member when obj is true", { timeout: 8000 }, function (t, done) {
    helper.load(redisNode, makeInFlow("bzpopmin", "test:in:bzpopmin:json", true), function () {
      const h = helper.getNode("h");
      const c = direct();

      h.on("input", function (msg) {
        c.disconnect();
        try {
          msg.payload.member.should.be.an.Object();
          msg.payload.member.name.should.equal("job1");
          msg.payload.score.should.equal(3);
          done();
        } catch (e) {
          done(e);
        }
      });

      triggerWhenReady(
        waitForBlockedCommand(c, "bzpopmin"),
        () => c.zadd("test:in:bzpopmin:json", 3, JSON.stringify({ name: "job1" })),
        done
      );
    });
  });

  // ── bzpopmax ───────────────────────────────────────────────────────────

  it(
    "bzpopmax — emits {member, score} popping the highest-score element first",
    { timeout: 8000 },
    function (t, done) {
      const c = direct();

      // Pre-populate both members so bzpopmax sees them together and picks the maximum
      Promise.all([
        c.zadd("test:in:bzpopmax", 10, "task-high"),
        c.zadd("test:in:bzpopmax", 1, "task-low"),
      ])
        .then(() => {
          helper.load(redisNode, makeInFlow("bzpopmax", "test:in:bzpopmax", false), function () {
            const h = helper.getNode("h");

            h.on("input", function (msg) {
              c.disconnect();
              try {
                msg.topic.should.equal("test:in:bzpopmax");
                msg.payload.member.should.equal("task-high");
                msg.payload.score.should.equal(10);
                done();
              } catch (e) {
                done(e);
              }
            });
          });
        })
        .catch(done);
    }
  );

  it("bzpopmax — score is returned as a float", { timeout: 8000 }, function (t, done) {
    helper.load(redisNode, makeInFlow("bzpopmax", "test:in:bzpopmax:float", false), function () {
      const h = helper.getNode("h");
      const c = direct();

      h.on("input", function (msg) {
        c.disconnect();
        try {
          msg.payload.score.should.equal(3.14);
          done();
        } catch (e) {
          done(e);
        }
      });

      triggerWhenReady(
        waitForBlockedCommand(c, "bzpopmax"),
        () => c.zadd("test:in:bzpopmax:float", 3.14, "pi-task"),
        done
      );
    });
  });

  // ── auto-recovery ────────────────────────────────────────────────────────

  it(
    "blpop — clears retrying status after a transient connection error",
    { timeout: 8000 },
    async function () {
      const originalBlpop = Redis.prototype.blpop;
      Redis.prototype.blpop = function () {
        Redis.prototype.blpop = originalBlpop;
        return Promise.reject(new Error("Connection is closed."));
      };

      try {
        await helper.load(redisNode, makeInFlow("blpop", "test:in:recover:status", false));
        const inNode = helper.getNode("in");
        const h = helper.getNode("h");
        await waitForStatus(inNode, (s) => s.fill === "yellow" && s.text === "retrying");

        // Status is restored before send(), so watch for green before the recovery write.
        const connectedP = waitForStatus(
          inNode,
          (status) => status.fill === "green" && status.text === "connected",
          8000
        );
        const msgP = new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("no message after blpop recovery")),
            8000
          );
          h.once("input", (m) => {
            clearTimeout(timer);
            resolve(m);
          });
        });

        const c = direct();
        await c.rpush("test:in:recover:status", "after-recovery");
        const msg = await msgP;
        msg.payload.should.equal("after-recovery");
        (await connectedP).fill.should.equal("green");
        c.disconnect();
      } finally {
        Redis.prototype.blpop = originalBlpop;
      }
    }
  );

  it(
    "blpop — recovers and keeps consuming after a transient connection error",
    { timeout: 8000 },
    function (t, done) {
      const originalBlpop = Redis.prototype.blpop;
      // Reject the first blpop (simulate a dropped connection), then restore the
      // real implementation for every subsequent call.
      Redis.prototype.blpop = function () {
        Redis.prototype.blpop = originalBlpop;
        return Promise.reject(new Error("Connection is closed."));
      };

      helper.load(redisNode, makeInFlow("blpop", "test:in:recover:blpop", false), function () {
        const h = helper.getNode("h");
        const c = direct();
        const giveUp = setTimeout(function () {
          Redis.prototype.blpop = originalBlpop;
          c.disconnect();
          done(new Error("no message received — blocking loop did not recover from the error"));
        }, 4000);

        h.on("input", function (msg) {
          clearTimeout(giveUp);
          Redis.prototype.blpop = originalBlpop;
          c.disconnect();
          try {
            msg.payload.should.equal("after-recovery");
            done();
          } catch (e) {
            done(e);
          }
        });

        triggerWhenReady(
          waitForBlockedCommand(c, "blpop"),
          () => c.rpush("test:in:recover:blpop", "after-recovery"),
          done
        );
      });
    }
  );

  it(
    "xreadgroup — recovers and keeps consuming after a transient connection error",
    { timeout: 8000 },
    async function () {
      const STREAM = "testinxrgrecover";
      const GROUP = "grprecover";
      const c = direct();
      const originalXreadgroup = Redis.prototype.xreadgroup;
      Redis.prototype.xreadgroup = function () {
        Redis.prototype.xreadgroup = originalXreadgroup;
        return Promise.reject(new Error("Connection is closed."));
      };

      try {
        await c.xgroup("CREATE", STREAM, GROUP, "0", "MKSTREAM");
        await c.xadd(STREAM, "*", "k", "v");

        await helper.load(
          redisNode,
          makeInFlow("xreadgroup", `${STREAM}:>`, true, {
            timeout: 0,
            groupname: GROUP,
            consumername: "consumer-1",
          })
        );
        const h = helper.getNode("h");
        const received = new Promise((resolve) => h.once("input", resolve));
        let giveUpTimer;
        const giveUp = new Promise((_, reject) => {
          giveUpTimer = setTimeout(
            () => reject(new Error("no message received — xreadgroup loop did not recover")),
            4000
          );
        });
        const msg = await Promise.race([received, giveUp]);
        clearTimeout(giveUpTimer);

        msg.payload.k.should.equal("v");
      } finally {
        Redis.prototype.xreadgroup = originalXreadgroup;
        c.disconnect();
      }
    }
  );

  it(
    "blpop — stops cleanly when the node closes during a retry backoff",
    { timeout: 8000 },
    async function () {
      const originalBlpop = Redis.prototype.blpop;
      // Always reject so the loop stays in the retry/backoff cycle.
      Redis.prototype.blpop = function () {
        return Promise.reject(new Error("Connection is closed."));
      };

      const rejections = [];
      const onRejection = (err) => rejections.push(err);
      process.on("unhandledRejection", onRejection);
      try {
        await helper.load(redisNode, makeInFlow("blpop", "test:in:recover:close", false));
        const inNode = helper.getNode("in");
        // Wait for the node to actually enter its retry/backoff status before closing it,
        // rather than guessing how long that takes.
        await waitForStatus(inNode, (s) => s.fill === "yellow" && s.text === "retrying");
        await helper.unload();
        // Rejections surface after the microtask queue drains; one macrotask turn is enough.
        await yieldToLoop();
        rejections.should.eql([]);
      } finally {
        process.removeListener("unhandledRejection", onRejection);
        Redis.prototype.blpop = originalBlpop;
      }
    }
  );

  // Replaces a Redis.prototype method with one that records its arguments, emits "called",
  // and then waits (no reply) until abort() or release(reply). Returns the controls.
  function stubCommand(method) {
    const original = Redis.prototype[method];
    const ee = new EventEmitter();
    const controller = new AbortController();
    const calls = [];
    Redis.prototype[method] = async function (...args) {
      calls.push(args);
      ee.emit("called", args);
      const [reply] = await once(ee, "release", { signal: controller.signal });
      return reply;
    };
    return {
      ee,
      calls,
      // Resolves once the stub has been called (it may already have been called).
      async called() {
        if (calls.length === 0) {
          await once(ee, "called", { signal: AbortSignal.timeout(5000) });
        }
      },
      restore() {
        controller.abort();
        Redis.prototype[method] = original;
      },
    };
  }

  async function statusSeen(node, text) {
    if (node.status.args.some(([s]) => s && s.text === text)) {
      return;
    }
    await waitForStatus(node, (s) => s.text === text, 3000);
  }

  // ── R1/R2/R3 xreadgroup replay, COUNT, late completion ─────────────────

  it(
    "xreadgroup — replays the pending list in batches, then follows new entries with >",
    { timeout: 15000 },
    async function () {
      const STREAM = "testinxrg:replay";
      const GROUP = "grpreplay";
      const c = direct();
      try {
        await c.del(STREAM);
        await c.xgroup("CREATE", STREAM, GROUP, "0", "MKSTREAM");
        const ids = [];
        for (let i = 0; i < 250; i++) {
          ids.push(await c.xadd(STREAM, "*", "n", String(i)));
        }
        await c.xreadgroup("GROUP", GROUP, "consumer-1", "STREAMS", STREAM, ">");
        await c.xdel(STREAM, ids[10]);
        await helper.load(
          redisNode,
          makeInFlow("xreadgroup", `${STREAM}:0`, true, {
            timeout: 0,
            groupname: GROUP,
            consumername: "consumer-1",
          })
        );
        const h = helper.getNode("h");
        const got = [];
        // Counts every delivery, also after the loop below stops reading.
        let delivered = 0;
        h.on("input", () => delivered++);
        const signal = AbortSignal.timeout(10000);
        let liveId;
        for await (const [msg] of on(h, "input", { signal })) {
          got.push(msg);
          if (got.length === 250) {
            liveId = await c.xadd(STREAM, "*", "n", "live");
          }
          if (got.length === 251) {
            break;
          }
        }
        got
          .slice(0, 250)
          .map((m) => m.messageId)
          .should.eql(ids);
        (got[10].payload === null).should.be.true();
        got[10].deleted.should.be.true();
        (got[9].deleted === undefined).should.be.true();
        got[9].payload.n.should.equal("9");
        got[250].messageId.should.equal(liveId);
        got[250].payload.n.should.equal("live");
        // No entry is sent a second time while the loop waits on ">".
        await yieldToLoop();
        delivered.should.equal(251);
      } finally {
        c.disconnect();
      }
    }
  );

  it("xreadgroup — reads with COUNT 100", { timeout: 8000 }, async function () {
    const stub = stubCommand("xreadgroup");
    try {
      await helper.load(
        redisNode,
        makeInFlow("xreadgroup", "testinxrg:count:>", true, {
          timeout: 0,
          groupname: "g",
          consumername: "c",
        })
      );
      await stub.called();
      const args = stub.calls[0];
      args[args.indexOf("COUNT") + 1].should.equal(100);
      args.slice(-2).should.eql(["testinxrg:count", ">"]);
    } finally {
      stub.restore();
    }
  });

  [
    ["xreadgroup", "testinxrg:late:>", { groupname: "g", consumername: "c" }],
    ["blpop", "test:in:late", {}],
  ].forEach(([command, topic, extra]) => {
    it(
      `${command} — does not send a reply that arrives after the node closed`,
      { timeout: 8000 },
      async function () {
        const stub = stubCommand(command);
        try {
          await helper.load(redisNode, makeInFlow(command, topic, false, { timeout: 0, ...extra }));
          const inNode = helper.getNode("in");
          await stub.called();
          await helper.unload();
          const reply =
            command === "blpop" ? [topic, "late"] : [["testinxrg:late", [["1-0", ["k", "v"]]]]];
          stub.ee.emit("release", reply);
          // One macrotask turn runs every pending microtask of the loop.
          await yieldToLoop();
          inNode.send.callCount.should.equal(0);
          stub.calls.length.should.equal(1);
        } finally {
          stub.restore();
        }
      }
    );
  });

  // ── R4 topic validation before connecting ──────────────────────────────

  [
    ["a topic without a separator", "no-colon-here"],
    ["an absent topic", undefined],
  ].forEach(([title, topic]) => {
    it(`xreadgroup — ${title} fails without opening a connection`, async function () {
      const originalConnect = Redis.prototype.connect;
      let connects = 0;
      Redis.prototype.connect = function (...args) {
        connects += 1;
        return originalConnect.apply(this, args);
      };
      try {
        const flow = makeInFlow("xreadgroup", topic, true, { groupname: "g", consumername: "c" });
        await helper.load(redisNode, flow);
        const inNode = helper.getNode("in");
        inNode.error.callCount.should.equal(1);
        String(inNode.error.firstCall.args[0]).should.match(/Topic/);
        inNode.status.lastCall.args[0].text.should.equal("invalid topic");
        connects.should.equal(0);
      } finally {
        Redis.prototype.connect = originalConnect;
      }
    });
  });

  // ── R10 timeout validation ─────────────────────────────────────────────

  [
    ["absent", undefined, 0],
    ["empty", "", 0],
    ["0", 0, 0],
    ["a fraction", "0.5", 0.5],
  ].forEach(([title, timeout, expected]) => {
    it(`blpop — timeout ${title} blocks with ${expected}`, { timeout: 8000 }, async function () {
      const stub = stubCommand("blpop");
      try {
        const flow = makeInFlow("blpop", "test:in:timeout", false);
        if (timeout === undefined) {
          delete flow[1].timeout;
        } else {
          flow[1].timeout = timeout;
        }
        await helper.load(redisNode, flow);
        await stub.called();
        stub.calls[0].should.eql(["test:in:timeout", expected]);
      } finally {
        stub.restore();
      }
    });
  });

  ["abc", "-1"].forEach((timeout) => {
    it(`blpop — invalid timeout "${timeout}" reports an error and does not loop`, async function () {
      const stub = stubCommand("blpop");
      try {
        const flow = makeInFlow("blpop", "test:in:timeout", false, { timeout });
        await helper.load(redisNode, flow);
        const inNode = helper.getNode("in");
        inNode.error.callCount.should.equal(1);
        String(inNode.error.firstCall.args[0]).should.match(/timeout/i);
        inNode.status.lastCall.args[0].text.should.equal("invalid timeout");
        await yieldToLoop();
        stub.calls.length.should.equal(0);
      } finally {
        stub.restore();
      }
    });
  });

  // ── subscribed status ──────────────────────────────────────────────────

  [
    ["subscribe", "test:in:status:ch"],
    ["psubscribe", "test:in:status:*"],
  ].forEach(([command, topic]) => {
    it(`${command} — shows a subscribed status once SUBSCRIBE succeeded`, async function () {
      await helper.load(redisNode, makeInFlow(command, topic, false, { timeout: 0 }));
      await statusSeen(helper.getNode("in"), "subscribed");
    });
  });
});
