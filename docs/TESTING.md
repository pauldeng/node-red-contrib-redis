# Testing

This repository uses Node's built-in test runner (`node:test`) with a real Node-RED child
process (`test/helpers/node-red.js`, one per spec file) for runtime coverage and Playwright for
real Node-RED editor coverage. The Playwright helper starts its Node-RED through the same
harness. `npm test` manages Redis and Valkey deployments with Docker so the suite can
verify unauthenticated standalone, authenticated standalone, Cluster, Sentinel, a
Unix-socket-only deployment, and optional AWS MemoryDB behavior, against both engines.

## Prerequisite

Docker Engine with the Compose plugin must be usable by the current user, or via
passwordless `sudo -n docker`.

`npm test` runs `scripts/ensure-docker-ubuntu.sh` first. On Ubuntu 22.04, 24.04, or
26.04 it checks for `docker` and `docker compose`; if either is missing, it installs Docker
Engine using Docker's official apt repository flow. Installation may prompt for `sudo`.
If Docker is installed but the current shell has not picked up docker-group membership yet,
the runner falls back to `sudo -n docker` when available. On non-Ubuntu hosts, install
Docker yourself before running the suite.

Do not start a separate Redis on the test ports while running `npm test`; the runner owns
one local deployment at a time and tears it down with volumes before continuing.

## Async style check

`npm run check:async-style` checks owner rules A1 and A2.

- A1: use async/await with try/catch. Do not use `new Promise`, `Promise.*` or `.then`,
  `.catch`, `.finally` chains. Nothing exempts A1.
- A2: do not sleep or poll. Wait for an event with a deadline. A timer is allowed only as a
  deadline, a retry backoff or a debounce. Put `// async-style: <reason>` on that line. The
  comment exempts A2 only.

The check parses JavaScript with `acorn`, so comments, strings and regex literals cannot
confuse it. It parses the JavaScript in `<script>` blocks of `.html` files. A file that does not
parse is a violation. The comment must be on the same or the previous line.

Shell scripts, workflow files (`.github/workflows`) and Compose files get a line check for
`sleep` (A2 only). The exemption there is `# async-style: <reason>`.

CI runs `npm run check:async-style` with no arguments: the default scan covers `redis.js`,
`redis.html`, `lib`, `resources`, `scripts`, `test` (all specs, helpers and Playwright files),
`test/deployments` and `.github`. Test the check itself with
`node --test scripts/check-async-style.test.js`.

## Test tiers

`npm test` is the local default. It runs all specs on all deployments.

`npm run test:ci` is the GitHub CI tier. It sets `TEST_TIER=ci`. It runs only the CI
deployments, and each one runs an explicit list of spec files kept in
`scripts/run-deployment-tests.js`:

| Deployment      | CI specs                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------- |
| `single-noauth` | `CI_SPECS` (connections, status, in, out, command, lua, instance, ioredis characterization, command datalist) |
| `valkey-noauth` | `CI_SPECS`                                                                                                    |
| `single-auth`   | `redis_credentials_spec.js`, `redis_connections_spec.js`                                                      |
| `cluster-auth`  | `redis_cluster_deployment_spec.js`                                                                            |
| `sentinel-auth` | `redis_sentinel_deployment_spec.js`                                                                           |

The stalled-peer deadline and stalled-QUIT proxy cases live in `test/redis_status_slow_spec.js`.
It runs in `npm test` and is not in `CI_SPECS`.

`valkey-cluster-auth`, `valkey-sentinel-auth`, `valkey-auth`, `single-unix` and `memorydb`
run locally only. The tier run fails if a listed spec file does not exist. Selection is by this
list, not by skips inside tests. Run one deployment with `npm run test:ci -- single-noauth`.

## Runtime coverage gate and measured record (T4, PLAN 6.5 and 6.6)

Each CI deployment job runs with `TEST_COVERAGE=1` and uploads its raw V8 data
(`test-results/coverage/<deployment>/raw`, artifact `coverage-raw-<deployment>`).
The `coverage` job needs the whole matrix (a failed job fails it), downloads all raw folders into
one directory and runs `c8 report` and `c8 check-coverage` for `redis.js` and `lib/**`. The
thresholds in `.github/workflows/ci.yml` are one point below the measured combined CI value:
lines 93, branches 87, functions 94.

| Set (redis.js + lib/, merged)                                   | Lines | Branches | Functions |
| --------------------------------------------------------------- | ----- | -------- | --------- |
| CI tier (5 deployments)                                         | 94.06 | 88.39    | 95        |
| All local deployments (`TEST_COVERAGE=1 npm test`, no MemoryDB) | 96.08 | 89.71    | 96.66     |
| Before T4, standalone only                                      | 95.13 | 86.81    | 95        |

Uncovered runtime lines (all local deployments merged, 2026-12-11), each accepted for the
reason given. Each entry names the code. Line numbers are not listed, because they go out of date.

| Where                                                                                       | Why it is not covered                                                                                                            |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `redis.js`: `redis-in` subscribe error after close, terminal connect failure                | Race windows (an error after close; a client that ends during connect) a flow cannot time reliably                               |
| `redis.js`: Lua library load with no cluster master                                         | A live cluster always has masters; ioredis fails earlier when none is known                                                      |
| `redis.js`: shared Lua library load failure                                                 | The load error path for a second waiting node; the single-node failure path is covered                                           |
| `redis.js`: `redis-lua-script` input after close                                            | Node-RED stops delivering input to a closed node                                                                                 |
| `redis.js`: context store given as a module object                                          | The harness passes settings as JSON, so a store can only be named by string                                                      |
| `redis.js`: `redis-instance` context write that throws                                      | No real store throws on `set` with a valid key                                                                                   |
| `lib/args.js`: empty env name, non-object secrets, bad stored JSON                          | Defensive input guards; the editor never sends these shapes                                                                      |
| `lib/connections.js`: cluster client from a non-array options value                         | Cluster options from the editor are always an array or a cluster flag with an options object                                     |
| `lib/connections.js`: non-abort error in the QUIT wait                                      | `once()` with only an abort signal rejects with AbortError alone                                                                 |
| `lib/diagnostics.js`: ROLE error rethrow, log without node, late respond after the deadline | Race windows after the route deadline and a ROLE failure other than NOPERM; the deadline path itself is covered by the slow spec |

Test time per deployment (2026-12-11). Local `npm test`: single-noauth, single-auth,
valkey-noauth and valkey-auth about 31-32 s each, sentinel-auth and valkey-sentinel-auth 15 s,
cluster-auth and valkey-cluster-auth 3-4 s, single-unix 1.6 s; 209 s in total with Docker
startup (before T4: about 40 s for each standalone deployment). CI tier (`npm run test:ci`):
single-noauth and valkey-noauth about 18 s, sentinel-auth 15 s, cluster-auth 3.5 s, single-auth
2.5 s; 83 s in total with Docker startup. Run `TEST_COVERAGE=1 npm test` again after a test or runtime change and
update the thresholds only when the CI value moves.

## Main command

Run all deployment tests:

```bash
npm test
```

Images are pinned as literal tags in every `compose.yml` (`redis:8.12.2`,
`valkey/valkey:9.2.2`); the maintainer updates them by hand (no scheduled job). There is no minimum-supported-version
matrix. The runner derives the image list from `docker compose config --images` (no second list
in the scripts), pulls each unique image once, and reuses it for the run. It verifies the
expected engine and logs the resolved version from `INFO server` for every deployment, but does
not fail on a specific version.

Run only some deployments (CI runs one matrix job per deployment):

```bash
npm test -- single-noauth valkey-sentinel-auth
```

The runner keeps going after a failed deployment, saves `docker compose logs` of every failed
deployment (including startup failures) to `test-results/deployment-logs/<name>.log` (ignored by
git), prints a summary table (result, pass/fail counts, test and startup duration), and exits
non-zero if any deployment failed. `TEST_COVERAGE=1 npm test` sets `NODE_V8_COVERAGE` for each deployment, so the
test files and the Node-RED child processes of the real harness write V8 coverage. `c8` reports
`redis.js` and `lib/` for each deployment in the summary. The run fails if the report is empty
or has no data for those files. The raw data stays in
`test-results/coverage/<deployment>/raw`.

Readiness uses Docker healthchecks only, consumed through `docker compose up --wait
--wait-timeout` — the runner has no sleep or poll loops. Standalone services run an
(authenticated where applicable) `redis-cli`/`valkey-cli` PING; `single-unix` pings over the
socket; each Sentinel's healthcheck requires a promotable replica (the rule the runner used to
poll). Cluster deployments (`cluster-auth`, `valkey-cluster-auth`, the cluster part of
`playwright-editor`) start the two primaries with `up --wait`, then run the one-shot
`cluster-init` service (`CLUSTER MEET` + `ADDSLOTSRANGE`; its exit code is the result) and
finally start the idle `cluster-ready` service, whose healthcheck verifies both nodes report
`cluster_state:ok` with 16384 slots assigned. Both are in compose `profiles` so a plain `up`
skips them.

The runner executes these deployments sequentially:

- `single-noauth`: Redis image on `127.0.0.1:6379`; standalone specs.
- `single-auth`: Redis image on `127.0.0.1:6379` with ACL username/password; the same
  standalone specs as `single-noauth`, run again under authentication. This is
  deliberately redundant with `single-noauth`: it protects against connection-keying and
  credential-merge regressions that only manifest when a config carries auth options, across
  the entire command surface, not just the auth-specific specs.
- `cluster-auth`: Redis image, two authenticated Cluster masters with all slots assigned;
  topology specs plus Redis 7.2-supported cluster-prone command coverage.
- `sentinel-auth`: Redis image, three authenticated Redis data nodes plus three Sentinel
  processes; topology specs plus Redis 7.2-supported cluster-prone command coverage.
- `valkey-noauth`/`valkey-auth`: the same full standalone suite against Valkey, noauth and
  authenticated. `valkey-cluster-auth` and `valkey-sentinel-auth` run the topology suites
  against Valkey instead of Redis, reusing the exact same spec files (the Valkey Docker image
  ships `redis-server`/`redis-cli`/`redis-sentinel` as symlinks to its own binaries, so no
  command/entrypoint changes were needed). Redis-8.10-only cases (bundled modules, new
  commands and command options, ACL/argument-validation fixes) self-skip on Valkey via a
  `COMMAND INFO` or syntax-probe capability check — see `test/helpers/capability.js`. The
  live `redis-command` datalist-vs-`COMMAND LIST` completeness audit (which expects an exact
  match) self-skips on Valkey entirely, since Valkey doesn't bundle Redis's modules.
- `single-unix`: a temporary Unix-socket-only deployment (TCP disabled, `port 0`) proving the
  `redis-config` Unix socket transport end-to-end. The socket file lives in a host directory
  created with `fs.mkdtempSync` and bind-mounted in for this one deployment, then removed
  afterward — never committed to the repo. `test/deployments/single-unix/redis.conf` and
  `compose.yml` are a working example of the general setup (`unixsocket`/`unixsocketperm` plus
  a shared bind mount) documented in the `redis-config` help text's "Unix socket setup" entry.
- `memorydb`: optional AWS MemoryDB topology specs when `MEMORYDB_ENABLED=1`.

Tests wait for events with deadlines (`/comms` status and debug records, MONITOR records,
Redis replies); there are no sleeps or poll loops. Blocking reads find their data already pushed
when they start.

The topology specs (`redis_cluster_deployment_spec.js`, `redis_sentinel_deployment_spec.js`,
`redis_unix_socket_deployment_spec.js`, `memorydb_deployment_spec.js`) deploy many
inject -> node -> check -> debug chains at once through `test/helpers/topology.js`.
`test/helpers/cluster-prone.js` holds one case per routing class (single key, multi-key in one
slot, multi-key across slots, streams, blocking commands, transactions, Lua). The Sentinel
failover case waits for the `+switch-master` event. `ioredis_v6_characterization_spec.js` checks
reply shapes through `redis-command` and pins ioredis behavior with direct clients.

Run the browser editor suite:

```bash
npm run test:playwright
```

The Playwright runner starts its own Docker deployment with no-auth standalone Redis,
authenticated standalone Redis, and a two-node authenticated Redis Cluster. It then starts
real Node-RED editor instances and verifies `redis-config` JSON/env/cluster editing, Lua
library-save metadata, `redis-in` command field visibility, and `redis-command` typedInput
initialization. MemoryDB editor coverage is skipped unless all `MEMORYDB_*` variables are
set.

The raw `node --test` command is still available for targeted iteration when you have
already started a compatible Redis yourself:

```bash
npm run test:node -- test/redis_in_spec.js
```

To run the raw full spec glob against a Redis you started yourself:

```bash
npm run test:node:all
```

`test:node:all` passes `--test-concurrency=1` so spec files run one at a time — they share
one live Redis/Valkey server and mutate global server state (`CONFIG SET`, ACL users,
`SLOWLOG`), which races under `node:test`'s default concurrent-file execution. The raw full
glob includes the topology specs. The Cluster, Sentinel and MemoryDB specs skip themselves
outside their matching `REDIS_DEPLOYMENT` (reported as skipped); the Unix socket spec skips
unless `REDIS_DEPLOYMENT=single-unix` and `REDIS_UNIX_SOCKET_PATH` are set. `npm test`
excludes all topology specs from standalone runs and executes them only in their own
deployment stage.

Standalone specs read connection details from:

- `REDIS_HOST`
- `REDIS_PORT`
- `REDIS_USERNAME`
- `REDIS_PASSWORD`

Tests that need an unreachable or misbehaving Redis start their own loopback peer on an
ephemeral port (for example the `redis-out` not-ready case, whose peer never answers the
handshake), so no extra address is needed.

The Docker runner sets the good-host variables automatically for local deployments.

## Release profile check

Run this check on your machine before each release. Never run it in CI.

1. Start a Redis. Set `REDIS_HOST` and `REDIS_PORT` if it is not `127.0.0.1:6379`.
2. Run `npm run profile`. It starts Node.js with `--expose-gc`. It takes about one minute.
3. Read the report. Each `FLAG` line is a failed threshold. The exit code is 1 when a flag is set.

The script (`scripts/profile.js`) starts real Node-RED children with `--expose-gc`. A Function node
in the flow reads `process.memoryUsage()` after a forced GC. Memory is sampled between batches of
1,000 messages. The script uses no timers.

| Check                | What it measures                                                                                                                                                          | Threshold                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Package CPU share    | Share of non-idle CPU samples of the workload window in `redis.js` and `lib/`. Cases: `redis-command` (SET, GET), `redis-out` (RPUSH), `redis-in` (subscribe, xreadgroup) | At most 10 %                                                                                       |
| Leaks over redeploys | 200 redeploys of a flow with every node type: heap after GC, `CLIENT LIST` count, sockets of the child                                                                    | Heap growth below 5 MB. Counts return to the start value                                           |
| Memory under load    | Peak and after-GC heap and external, and peak rss, during the 10,000-message runs                                                                                         | Heap after GC grows less than 10 MB. External after GC grows less than 10 MB (two separate limits) |
| Large replies        | Sampled peak growth for a 10 MB string, a 100,000-element LRANGE and a 100 x 100 KB xreadgroup batch                                                                      | Node peak at most 1.5 times the direct ioredis growth                                              |

The thresholds are constants at the top of `scripts/profile.js`.

- Each message case runs in its own Node-RED child. A Function node in the child profiles
  each measured batch alone: it starts the profile before the batch and stops it when the batch
  ends, before any memory probe. The warm-up batch is not profiled. The script adds the samples of
  all batches and gates on the total share. An empty batch profile fails the check. A flagged case
  keeps the profile of its last batch.
- The report also shows messages per second, the scaffold rate (a flow with no Redis node) and the
  microseconds per message above the scaffold. These numbers include the time of Node-RED and
  ioredis. They are for information. No threshold applies to them. This check measures the code of
  this package only.
- The script waits for the expected `connected` or `subscribed` statuses before it sends load.
  The redeploy check also fails when the flow opens no connection, when `CLIENT LIST` or the
  child sockets do not return to the start value, or when the listener counts of the
  `redis-instance` client grow.
- A large reply is checked inside the child. The size must match, and the memory is read while
  the reply is live. The report calls this a sampled peak. The script reads the same reply
  through ioredis alone in the parent (largest of 3 runs, after a forced GC). The direct read
  is a baseline for the memory that ioredis itself allocates. The gate compares the growth in the
  Node-RED flow (this package, message delivery and the sink Function) with that baseline. The payload ratio is for information only, because ioredis and V8 need
  many times the payload bytes for a reply of small strings.
- When a memory check fails (heap or external growth, a large reply, the redeploy heap), the
  script runs that case again with `--heap-prof` and takes a heap
  snapshot before and after. It prints the kept paths and the constructors that grew most.
- Set `PROFILE_MESSAGES` or `PROFILE_REDEPLOYS` (positive integers) to shorten a run. Redis keys use a per-run prefix. The script deletes them at the end.

## AWS MemoryDB

MemoryDB tests are opt-in and use environment variables only. Do not commit MemoryDB
endpoints or credentials.

Required variables:

```bash
export MEMORYDB_ENABLED=1
export MEMORYDB_ENDPOINT="clustercfg.example.memorydb.region.amazonaws.com"
export MEMORYDB_PORT="6379"
export MEMORYDB_USERNAME="..."
export MEMORYDB_PASSWORD="..."
```

The MemoryDB `redis-config` simulation uses cluster mode with a single startup node:

```json
[
  {
    "dnsLookupStrategy": "identity",
    "host": "$MEMORYDB_ENDPOINT",
    "port": 6379,
    "username": "$MEMORYDB_USERNAME",
    "password": "$MEMORYDB_PASSWORD"
  }
]
```

The runtime interprets `dnsLookupStrategy: "identity"` as ioredis identity DNS lookup with
TLS enabled for the cluster connection.

## Test layout

Do not assume this list is exhaustive forever; confirm with `ls test/*_spec.js`.

Node behavior and lifecycle:

- `redis_in_spec.js` — `redis-in`: blocking pops, pub/sub, `xreadgroup`
- `redis_out_spec.js` — `redis-out`: `xadd`/`zadd`/list payload shaping
- `redis_command_spec.js` — `redis-command` argument and Params rows, SELECT warning, Block mode, and the "routes to its own config's DB" table for command, out and Lua
- `redis_status_spec.js` — real Node-RED harness: reachable/unreachable status for every node type (one table), `CLIENT KILL` reconnect, join while reconnecting, graceful close (QUIT count, rejected-QUIT proxy), missing config, maintNotifications rule, and the `POST /redis-config/test` route (success, redaction, Sentinel `ROLE`). It picks its own closed port
- `redis_connections_spec.js` — connection registry: sharing keys, reference counts, close
- `redis_status_slow_spec.js` — stalled-peer deadlines and bounded close (local only)
- `redis_instance_spec.js` — `redis-instance` client in flow/global context, close clears it, and the context-store rule. One Node-RED child for each `contextStorage` layout (settings are JSON, so a `require()`d store module object cannot be tested)
- `redis_credentials_spec.js` — `redis-config` secret merge: fake servers record the AUTH each configuration sends (single, legacy, env, cluster, Sentinel); `GET /flows` shows no secret; a guarded end-to-end auth case in the auth stage

Command-family coverage, all driving `redis-command` through `client.call`:

- `redis_command_matrix_spec.js` — string, list, hash, set, sorted-set, hyperloglog, bit and geo
  families as one table on the real Node-RED harness: one deploy, one row for each argument shape,
  reply shape and specially dispatched command; rows for commands the server lacks self-skip
- `redis_command_matrix_server_spec.js` — the key, stream, server and Redis 8.10/8.12 command
  families on the real Node-RED harness. One deploy holds one row per argument or reply shape
  the `redis-command` node produces (SCAN cursor, SORT, DUMP/RESTORE buffer, stream nested
  arrays and the lowercase `xread`/`xreadgroup` dispatch, flattened RESP3 maps such as
  `XINFO`, `COMMAND DOCS`, `ACL GETUSER`, `FT.INFO`, Block-mode `TS.READ`, a Catch error).
  Each row is seeded through a direct client and checked inside the flow. Rows for commands the
  server lacks (the Array type, Vector Sets, `XNACK`, `MAXCOUNT`/`MAXSIZE`, the bundled
  modules, `BACKUP`) self-skip from `COMMAND INFO`, so Valkey skips them. `SLOWLOG GET` changes
  `slowlog-log-slower-than` and restores it in `finally`; the `ACL` test user is deleted in
  `after`. One more test redeploys while a Block-mode `XREAD` is blocked.
- `redis_lua_spec.js` — `redis-lua-script` on the real Node-RED harness: Script mode
  (`EVAL`/`EVAL_RO`, stored `EVALSHA`/`EVALSHA_RO` with `NOSCRIPT` recovery), Function mode
  (`FCALL`/`FCALL_RO`, "Function not found" recovery, reload coalescing), keys/ARGV handling,
  configuration and load-failure status, block mode (CLIENT LIST proof of the dedicated
  connection), close during a load or an in-flight `FCALL`, and the shared-connection status
  fan-out (`CLIENT KILL ID`). The Redis commands each node sends are observed with `MONITOR`
- `redis_command_datalist_spec.js` — compares the live `redis-command` datalist with
  `COMMAND LIST`: every command the deployed Redis supports must be suggested or named in
  `DATALIST_EXCLUSIONS`, and every suggestion must be supported. This current-target audit
  self-skips when `COMMAND LIST` itself is unsupported (a pre-7.0 subcommand) or when the
  connected server is Valkey (whose command catalog structurally lacks Redis's bundled
  modules); it is not a compatibility-floor check
- `ioredis_v6_characterization_spec.js` — characterization tests pinning the legacy
  (pre-ioredis-v6, RESP2-equivalent) reply shapes for `HRANDFIELD WITHVALUES`, `VSIM
WITHSCORES`, `XREAD`, `XREADGROUP`, and the ten ioredis "sorted-set pair" commands, all sent
  through `redis-command` in uppercase (the case the editor saves/suggests). These commands
  have case-sensitive argument/reply transformers in ioredis v6, so this file is the
  known-good baseline the `CASE_SENSITIVE_TRANSFORM_COMMANDS` dispatch-set extension in
  `lib/args.js` must keep passing; the `VSIM` case self-skips via `COMMAND INFO` when Vector Sets
  are unsupported

Deployment topology coverage:

- `redis_cluster_deployment_spec.js` — Cluster auth, same-slot success, cross-slot failure,
  pub/sub, blocking list, Lua fallback, same-slot FCALL + read-only Lua, block-mode
  Script/Function execution, Redis 7.2 cluster-prone commands, `SUNIONCARD`/`SDIFFCARD`
  same-slot/cross-slot coverage, and Redis 8.10's RESP3 `FT.SEARCH LIMIT` regression. Reused
  verbatim for `valkey-cluster-auth` (gated by `REDIS_DEPLOYMENT`); the Redis-8.10-only cases
  self-skip there via a `COMMAND INFO` capability check
- `redis_sentinel_deployment_spec.js` — Sentinel discovery/auth, pub/sub, blocking list, Lua, FCALL + read-only Lua, block-mode Script/Function with a `CLIENT LIST` dedicated-connection proof on the discovered master, failover/reconnect, Redis 7.2 cluster-prone commands. Reused
  verbatim for `valkey-sentinel-auth` (gated by `REDIS_DEPLOYMENT`)
- `redis_unix_socket_deployment_spec.js` — the `single-unix` deployment: `redis-config`'s
  connection-test endpoint and a normal `redis-command` round-trip over a Unix socket path,
  with TCP disabled entirely (`port 0`)
- `memorydb_deployment_spec.js` — opt-in AWS MemoryDB cluster/auth (JSON and env-var optionsType)/same-slot/cross-slot/Lua, read-only Lua + FCALL and block-mode coverage (gated on engine function support), and Redis 7.2 cluster-prone command coverage

The block-mode server-side proof (counting `CLIENT LIST` entries by `connectionName`) runs in
the standalone and Sentinel specs only: the cluster config path cannot carry an ioredis
`connectionName`, and the block/shared connection keying in `RedisLua` is topology-independent,
so cluster and MemoryDB keep execution-level block coverage.

Helpers:

- `test/helpers/node-red.js` — the real Node-RED harness: a Node-RED child process for each
  spec file, observed through the admin API and `/comms`. `deploy(flows, type)` (one at a time;
  it ends when, after the POST, Node-RED logs that the flows started and announces the revision
  that `POST /flows` returned; a missing-node-types log fails it at once), `inject(id)`,
  `mark()` and `waitFor(kind, predicate, { after, ms, sequence })` (history after the cursor
  first, then events; the default cursor is the last successful deploy). `sequence` is a list
  of predicates of the same kind that must match in order before `predicate` counts. Example:
  `waitFor("status", isConnected, { sequence: [isReconnecting] })`. `/comms` batches records for
  about 50 ms, so a record can arrive after `mark()` although Node-RED emitted it before. Give
  each node a unique id in each test, and use `sequence` when one node changes state twice.
  `stop()` ends every active `waitFor()` first. It sends SIGTERM and waits 20 s. It throws if it needed SIGKILL, because a killed child
  writes no coverage. Replaced `node-red-node-test-helper`, which is no longer a dependency.
- `test/helpers/flows.js` — flow builders for the harness: `flow()` puts nodes on a tab with
  x/y, plus `debug`, `inject`, `catchNode`, `complete` and `check` (asserts inside the flow,
  because the Debug node re-encodes values)
- `test/helpers/deployment.js` — active standalone Redis config and direct clients
- `test/helpers/topology.js` — batch cases (inject -> node -> check -> debug, plus a Catch node) for the topology specs: `caseFlow`, `runSequence`, `runBatch`, `runPubsubBlocking`
- `test/helpers/cluster-prone.js` — one case per routing class for Cluster, Sentinel, and MemoryDB
- `test/helpers/capability.js` — `isCommandSupported(command)` (a `COMMAND INFO` check) and
  `isCallSyntaxSupported(args)` (tries the call, treats a syntax error as "unsupported") for
  self-skipping Redis-8.10-only test cases scattered across the command-family specs when run
  against Valkey or an older Redis

Browser editor coverage:

- `test/playwright/redis-editor.spec.js` — real Node-RED editor tests
- `test/playwright/helpers/node-red-editor.js` — Node-RED editor launch and interaction helpers
- `test/deployments/playwright-editor/` — Docker Compose deployment used by `npm run test:playwright`

### Editor coverage gate

After the Playwright run, run `npm run test:playwright:coverage`. Each Playwright test records
V8 coverage of `resources/redis-editor.js` in `test-results/editor-coverage/`. The check script
merges the files with `v8-to-istanbul`. It fails when lines are below 85 %. It also fails when
no entry matches the scoped resource URL, the recorded source differs from the current file, or
the entry has no ranges. A self-check, `test/playwright/check-editor-coverage.test.js`, covers
these failures and runs first. CI runs both steps in the editor job.

Last result: 94.8 % lines. The 423-line `COMMANDS` array is part of the total. Uncovered ranges
and reasons:

- Lines 29-30, 44: Sentinel primary password split and non-object options.
- Lines 62-67: merge of `password` and `sentinelPassword` into Sentinel options. The tests
  cover the array, AWS, and single-password paths.
- Lines 48-49: guard branch for empty secrets. Lines 81-82: invalid JSON in `parseSecrets`.
  Lines 87-88: the empty-value fallback of `asNumber`. They have no editor trigger.
- Lines 110-115: plain `host:port` parse. The tests use the bracketed IPv6 form.
- Lines 123-130: `formatEndpoint` branches. Lines 135-136: the array guard of
  `cleanKnownSingleKeys`. The AWS step does not reach them.
- Lines 176-177: copy of extra option keys in `cleanKnownSentinelKeys`.
- Lines 639-640: switch back to Script mode with a pristine Function template.
- Lines 705-706: the `module.exports` guard. It runs in Node, not in the browser.

## How the tests work

Behavioral specs follow one pattern:

1. `startNodeRed()` in `before()` starts one real Node-RED child for the spec file.
2. `nr.deploy(flows)` deploys many unique-id inject -> node -> check -> debug chains at once.
3. Tests inject, then `nr.waitFor(...)` the debug, status and Catch records, or use direct Redis
   clients and MONITOR.
4. `after()` deletes namespaced Redis keys and calls `nr.stop()`.

All test keys must be namespaced (`test:t4:<file>:`) and explicitly cleaned. Do not use
shared-test `FLUSHDB`. `SCRIPT FLUSH` is acceptable only when a test is specifically exercising
script-cache reload behavior.

Topology specs run one case per routing class (see `test/helpers/cluster-prone.js`): single
key, multi-key in one slot, multi-key across slots (Cluster and MemoryDB expect CROSSSLOT),
streams, blocking commands, transactions (Sentinel only) and Lua.

## Regression strategy

When behavior changes, add or adjust the narrowest test in the matching spec that fails
before the change and passes after. Prefer extending an existing spec. If you add, rename,
or remove a spec file, update this file.

## Change checklist

A change is complete when runtime, editor, help text, tests, examples and docs agree. Check each
item that your change touches.

- Runtime behavior changed: update the node section in `NODE_GUIDE.md`.
- Connection id, reference count or shutdown path changed: update `ARCHITECTURE.md`.
- User-visible behavior changed: update the help block in `redis.html` and add a `CHANGELOG.md`
  entry. Put changes to existing flow behavior under **Breaking changes**.
- Node type or `defaults` field added: update `README.md`.
- Test file added, renamed or removed: update the layout list in this file.
- Pattern easier to discover with a flow: add or update a file in `examples/`.
- Run `npm run check:docs` after you edit a doc.

Husky runs `lint-staged` (Prettier on staged files) and then `npm test` on pre-commit. A missing Docker or a failing deployment blocks the commit.

## Dependency audit

Run separately and interpret separately — a clean production audit does not imply a clean
full audit:

```bash
npm audit --omit=dev   # the release acceptance gate: must be 0 vulnerabilities
npm audit               # informational: reports the dev-tooling tree too
```

The invariant that matters does not change between refreshes:

- `npm audit --omit=dev` must report **0 vulnerabilities**. `ioredis` is the only production
  dependency this package ships, so this is the release acceptance gate.
- Full `npm audit` reports findings that are **all** reachable only through
  `devDependencies` used to build, run, or format the repository itself — never through the
  published package. Confirm this with `npm ls <package> --all`: every entry should resolve
  under `node-red` (editor/runtime/admin tooling, including its bundled `npm`).

Counts drift as advisories are published, so treat the numbers below as a dated observation
rather than an expected value. As of **2026-08-08**, with `node-red@5.0.4`,
`playwright@1.62.1`, `prettier@3.9.6`, `lint-staged@17.3.0`, and `ioredis@6.0.0` installed
(the `node:test` migration removed the `mocha` devDependency entirely):

- `npm audit --omit=dev` → **0 vulnerabilities**.
- Full `npm audit` → **13 development-tree vulnerabilities** (3 moderate, 10 high), all via
  `node-red`: `js-yaml`, `jsonata`, `tar`, `undici`, `brace-expansion`, `ip-address`, and the
  `@node-red/*`/`npm` packages that depend on them.

`node-red@5.0.4` is already the latest release on npm, so no non-breaking upgrade currently
resolves these — `npm audit`'s suggested fixes require `--force` and downgrade `node-red`
to a much older release (for example `node-red@2.2.3`) and must not be applied.
Re-check for a newer non-major release before every dependency refresh.
Do not allowlist these findings by severity or by dependency name in tooling config — this
note is the record of why they are currently unresolved, not a suppression.

If the registry's advisory endpoint returns a transient error (`invalid json response body
… /security/advisories/bulk`), retry; it is not a repository problem.
