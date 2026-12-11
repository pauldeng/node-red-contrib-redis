"use strict";

// Pure audit of the redis-command datalist (COMMANDS in resources/redis-editor.js) against the
// live COMMAND LIST. No Node-RED runtime: it needs only a Redis client.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { COMMANDS } = require("../resources/redis-editor.js");
const { directRedis } = require("./helpers/deployment");

// Commands present on this Redis 8.10 deployment (per COMMAND LIST) that are deliberately
// NOT suggested in the redis-command datalist. Each entry names the concrete reason so a
// future audit can tell an intentional omission from a stale one at a glance. Categorized
// by the server's own ACL categories (`COMMAND INFO <name>`) and command semantics, not by
// guesswork.
const DATALIST_EXCLUSIONS = new Set([
  // Administrative / connection-lifecycle / replication internals — dangerous or
  // meaningless through a shared pooled connection (several already excluded pre-dating
  // this project; see commit dc9124f).
  "ASKING",
  "BACKUP", // ACL categories @admin @dangerous on every subcommand but HELP; server-side
  // backup lifecycle (START/SEAL/ABORT/CLEANUP/STATUS/LIST) has no place beside application
  // commands. Still fully callable by typing BACKUP into the free-text command field.
  "BLESS", // ACL @dangerous on SET and CLEAR; key-protection flags have no place beside
  // application commands. Still callable by typing BLESS into the free-text command field.
  "DEBUG",
  "FAILOVER",
  "FLUSHALL",
  "FLUSHDB",
  "MONITOR",
  "PFDEBUG", // ACL category @admin
  "PFSELFTEST", // ACL category @admin
  "PSYNC",
  "QUIT", // would close the shared pooled connection out from under other nodes
  "REPLCONF",
  "REPLICAOF",
  "RESET",
  "RESTORE-ASKING", // internal cluster-migration variant of RESTORE
  "SAVE",
  "SHUTDOWN",
  "SLAVEOF",
  "SYNC",
  "TRIMSLOTS", // cluster-slot bulk key removal
  "XIDMPRECORD", // self-described "internal command" (stream IDMP metadata)
  "DIGEST", // undocumented in the public Redis command reference
  // RediSearch/RedisTimeSeries internal or admin-only surfaces.
  "FT.CONFIG", // ACL category @admin (distinct from the internal _FT.CONFIG)
  "FT.DROPINDEX", // ACL category @dangerous
  "FT._LIST", // ACL category @admin
  "FT._ALIASADDIFNX",
  "FT._ALIASDELIFX",
  "FT._ALTERIFNX",
  "FT._CREATEIFNX",
  "FT._DROPIFX",
  "FT._DROPINDEXIFX",
  "_FT.CONFIG", // ACL category @admin
  "_FT.CURSOR",
  "_FT.DEBUG", // ACL category @admin @dangerous; Redis 8.10 adds an internal subcommand
  // under this already-excluded root, so no new top-level entry is needed
  "SEARCH.CLUSTERINFO", // internal cluster coordination, not a user command
  "SEARCH.CLUSTERREFRESH",
  "SEARCH.CLUSTERSET",
  "TIMESERIES.CLUSTERSET",
  "TIMESERIES.REFRESHCLUSTER",
]);

// COMMAND LIST is a Redis 7.0+ subcommand. Self-skip on an older server rather than failing:
// this audit is scoped to the current-feature target, not the compatibility floor.
function isUnsupportedCommandListError(err) {
  return (
    err instanceof Error &&
    /Unknown subcommand or wrong number of arguments for ['"]LIST['"]/i.test(err.message)
  );
}

describe("COMMAND LIST capability detection", () => {
  it("recognizes the pre-7.0 unsupported-subcommand reply", () => {
    assert.equal(
      isUnsupportedCommandListError(
        new Error(
          "ERR Unknown subcommand or wrong number of arguments for 'LIST'. Try COMMAND HELP."
        )
      ),
      true
    );
  });

  it("does not hide unrelated Redis or transport failures", () => {
    for (const err of [
      new Error("NOPERM this user has no permissions"),
      new Error("connect ECONNRESET"),
    ]) {
      assert.equal(isUnsupportedCommandListError(err), false);
    }
  });
});

describe("redis-command datalist vs. live COMMAND LIST", () => {
  it(
    "suggests every supported command not in the documented exclusion list, and nothing unsupported",
    { timeout: 8000 },
    async (t) => {
      const client = directRedis();
      let liveRoots;
      try {
        // Scoped to the Redis 8.10+ target: Valkey does not bundle Search/JSON/Bloom/Cuckoo/CMS/
        // TopK/t-digest/Time Series and would fail the "stale suggestion" half on every one of
        // those command roots. Detect it via INFO server's Valkey-only server_name field.
        const info = await client.call("INFO", "server");
        if (/(?:^|\n)server_name:valkey/.test(info)) {
          t.skip();
          return;
        }
        let list;
        try {
          list = await client.call("COMMAND", "LIST");
        } catch (err) {
          if (!isUnsupportedCommandListError(err)) {
            throw err;
          }
          t.skip();
          return;
        }
        liveRoots = new Set(list.map((name) => name.split("|")[0].toUpperCase()));
      } finally {
        client.disconnect();
      }

      // Playwright checks that the editor renders exactly this array.
      const datalist = new Set(COMMANDS.map((name) => name.toUpperCase()));

      assert.deepEqual(
        [...datalist].filter((cmd) => DATALIST_EXCLUSIONS.has(cmd)).sort(),
        [],
        "commands that are both suggested and in DATALIST_EXCLUSIONS"
      );
      assert.deepEqual(
        [...liveRoots].filter((cmd) => !datalist.has(cmd) && !DATALIST_EXCLUSIONS.has(cmd)).sort(),
        [],
        "commands supported by this Redis but neither suggested nor in DATALIST_EXCLUSIONS"
      );
      assert.deepEqual(
        [...datalist].filter((cmd) => !liveRoots.has(cmd)).sort(),
        [],
        "datalist suggestions this Redis deployment does not actually register"
      );
    }
  );
});
