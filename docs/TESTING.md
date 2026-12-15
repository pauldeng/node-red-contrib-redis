# Testing

This repository uses the built-in test runner of Node.js (`node:test`). Runtime coverage uses a real child process of Node-RED (`test/helpers/node-red.js`, one for each spec file). Editor coverage uses Playwright with a real Node-RED. The Playwright helper starts its Node-RED through the same harness.

`npm test` manages the Redis and Valkey deployments with Docker. The suite verifies these deployments on Redis and on Valkey:

- unauthenticated standalone
- authenticated standalone
- Cluster
- Sentinel

It also verifies a deployment with a Unix socket only, on Redis. It verifies AWS MemoryDB if you enable it.

## Prerequisite

Docker Engine with the Compose plugin must be available to the current user, directly or through `sudo -n docker` without a password.

`npm test` first runs `scripts/ensure-docker-ubuntu.sh`. On Ubuntu 22.04, 24.04 or 26.04, the script checks for `docker` and `docker compose`. If one is not installed, the script installs Docker Engine with the official apt repository of Docker. The installation can ask for `sudo`.

If Docker is installed but the shell does not have the docker-group membership, the runner uses `sudo -n docker` when it is available. Before you run the suite on a host that is not Ubuntu, install Docker yourself.

While `npm test` runs, do not start a separate Redis on the test ports. The runner owns one local deployment at a time. It removes the deployment and its volumes before it continues.

## Async style check

`npm run check:async-style` checks the owner rules A1 and A2.

- **A1:** Use async/await with try/catch. Do not use `new Promise`, `Promise.*` or `.then`, `.catch` and `.finally` chains. No comment exempts A1.
- **A2:** Do not sleep or poll. Wait for an event with a deadline. A2 allows a timer only as a deadline, a retry backoff or a debounce. Put `// async-style: <reason>` on that line. The comment exempts A2 only.

The check parses JavaScript with `acorn`, so comments, strings and regex literals cannot cause a false result. It also parses the JavaScript in the `<script>` blocks of `.html` files. A file that does not parse is a violation. The comment must be on the same line or on the previous line.

Shell scripts, workflow files (`.github/workflows`) and Compose files get a line check for `sleep` (A2 only). The exemption there is `# async-style: <reason>`.

CI runs `npm run check:async-style` with no arguments. The default scan covers `redis.js`, `redis.html`, `lib`, `resources`, `scripts`, `test` (all specs, helpers and Playwright files), `test/deployments` and `.github`. To test the check itself, run `node --test scripts/check-async-style.test.js`.

## Test tiers

`npm test` is the local default. It runs all specs on all deployments.

`npm run test:ci` is the tier for GitHub CI. It sets `TEST_TIER=ci` and runs only the CI deployments. Each deployment runs an explicit list of spec files. The lists are in `scripts/run-deployment-tests.js`.

| Deployment      | CI specs                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------- |
| `single-noauth` | `CI_SPECS` (connections, status, in, out, command, lua, instance, ioredis characterization, command datalist) |
| `valkey-noauth` | `CI_SPECS`                                                                                                    |
| `single-auth`   | `redis_credentials_spec.js`, `redis_connections_spec.js`                                                      |
| `cluster-auth`  | `redis_cluster_deployment_spec.js`                                                                            |
| `sentinel-auth` | `redis_sentinel_deployment_spec.js`                                                                           |

The cases for the stalled-peer deadline and the stalled-QUIT proxy are in `test/redis_status_slow_spec.js`. This spec runs in `npm test`. It is not in `CI_SPECS`.

`valkey-cluster-auth`, `valkey-sentinel-auth`, `valkey-auth`, `single-unix` and `memorydb` run locally only. The tier run fails if a listed spec file does not exist. The list selects the specs. Inside a CI spec, a slow case can skip in the CI tier with `LOCAL_TIER_ONLY` from `test/helpers/deployment.js`. Two cases use it. They wait out the 10 s Lua reload deadline and a `redis-in` idle timeout. To run one deployment, use `npm run test:ci -- single-noauth`.

## Runtime coverage gate and measured record

Each CI deployment job runs with `TEST_COVERAGE=1`. It uploads its raw V8 data (`test-results/coverage/<deployment>/raw`, artifact `coverage-raw-<deployment>`).

The `coverage` job needs the whole matrix. If a matrix job fails, GitHub skips the `coverage` job and does not fail it. Each matrix job is a required check, so the merge stays blocked. The job downloads all raw folders into one directory. It runs `c8 report` and `c8 check-coverage` for `redis.js` and `lib/**`. The thresholds in `.github/workflows/ci.yml` are one point below the combined value measured in CI: lines 93, branches 87, functions 94.

| Set (redis.js + lib/, merged)                                   | Lines | Branches | Functions |
| --------------------------------------------------------------- | ----- | -------- | --------- |
| CI tier (5 deployments)                                         | 94.06 | 88.39    | 95        |
| All local deployments (`TEST_COVERAGE=1 npm test`, no MemoryDB) | 96.08 | 89.71    | 96.66     |
| Before T4, standalone only                                      | 95.13 | 86.81    | 95        |

Uncovered runtime lines (all local deployments merged, 2026-12-11). Each entry has an accepted reason. Each entry names the code. The table has no line numbers, because they become old.

| Where                                                                                       | Why it is not covered                                                                                               |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `redis.js`: `redis-in` subscribe error after close, terminal connect failure                | Race windows (an error after close, or a client that ends during connect) a flow cannot time reliably               |
| `redis.js`: Lua library load with no cluster master                                         | A live cluster always has masters. ioredis fails earlier when it knows no master                                    |
| `redis.js`: shared Lua library load failure                                                 | The load error path for a second node that waits. The tests cover the single-node failure path.                     |
| `redis.js`: context store given as a module object                                          | The harness passes settings as JSON, so a store can only be named by string                                         |
| `redis.js`: `redis-instance` context write that throws                                      | No real store throws on `set` with a valid key                                                                      |
| `lib/args.js`: empty env name, non-object secrets, bad stored JSON                          | Defensive input guards. The editor does not send these shapes.                                                      |
| `lib/connections.js`: cluster client from a non-array options value                         | Cluster options from the editor are always an array or a cluster flag with an options object                        |
| `lib/connections.js`: non-abort error in the QUIT wait                                      | `once()` with only an abort signal rejects with AbortError alone                                                    |
| `lib/diagnostics.js`: ROLE error rethrow, log without node, late respond after the deadline | Race windows after the route deadline and a ROLE failure other than NOPERM. The slow spec covers the deadline path. |

Test time for each deployment (2026-12-11):

- **Local `npm test`:** single-noauth, single-auth, valkey-noauth and valkey-auth take approximately 31 to 32 s each. sentinel-auth and valkey-sentinel-auth take 15 s. cluster-auth and valkey-cluster-auth take 3 to 4 s. single-unix takes 1.6 s. The total is 209 s with the Docker startup. Before T4, each standalone deployment took approximately 40 s.
- **CI tier (`npm run test:ci`):** single-noauth and valkey-noauth take approximately 19 to 21 s. sentinel-auth takes 15 s. cluster-auth takes 3.5 s. single-auth takes 2.5 s. The total is 83 s with the Docker startup.

After a change to a test or to the runtime, run `TEST_COVERAGE=1 npm test` again. To check the CI gate, run `TEST_COVERAGE=1 npm run test:ci`. Then merge the raw data of the five CI deployments and run `c8 check-coverage` with the CI thresholds, as the `coverage` job in `.github/workflows/ci.yml` does. On 2026-12-11 the merged CI value was 95.33 % lines, 90.3 % branches and 96.77 % functions. If the CI value does not change, do not change the thresholds.

## Main command

To run all deployment tests, use this command:

```bash
npm test
```

Every `compose.yml` pins the images as literal tags (`redis:8.12.2`, `valkey/valkey:9.2.2`). The maintainer changes them by hand. No scheduled job changes them. There is no matrix of minimum supported versions.

The runner gets the image list from `docker compose config --images`. The scripts have no second list. The runner pulls each unique image once and reuses it for the run. For each deployment, it verifies the expected engine and logs the version from `INFO server`. It does not fail on a specific version.

CI runs one matrix job for each deployment. To run only some deployments, use this command:

```bash
npm test -- single-noauth valkey-sentinel-auth
```

The runner continues after a failed deployment. It saves the `docker compose logs` of each failed deployment, also after a startup failure, to `test-results/deployment-logs/<name>.log`. Git ignores this folder. The runner prints a summary table (result, pass and fail counts, test and startup duration). It exits with a non-zero code if a deployment failed.

`TEST_COVERAGE=1 npm test` sets `NODE_V8_COVERAGE` for each deployment. The test files and the Node-RED child processes of the real harness then write V8 coverage. `c8` reports `redis.js` and `lib/` for each deployment in the summary. The run fails if the report is empty or has no data for those files. The raw data stays in `test-results/coverage/<deployment>/raw`.

Readiness uses only the Docker healthchecks. The runner reads them through `docker compose up --wait --wait-timeout`. The runner has no sleep or poll loops.

- Standalone services run a `redis-cli` or `valkey-cli` PING. The command uses authentication where the deployment has it.
- `single-unix` sends the PING over the socket.
- The healthcheck of each Sentinel needs a replica that Sentinel can promote. Before, the runner polled for this rule.
- The Cluster deployments (`cluster-auth`, `valkey-cluster-auth` and the cluster part of `playwright-editor`) start the two primaries with `up --wait`. Then they run the one-shot `cluster-init` service (`CLUSTER MEET` and `ADDSLOTSRANGE`). Its exit code is the result. At the end, they start the idle `cluster-ready` service. Its healthcheck verifies that both nodes report `cluster_state:ok` with 16384 slots assigned.
- `cluster-init` and `cluster-ready` are in compose `profiles`, so a plain `up` skips them.

The runner executes these deployments in sequence:

- `single-noauth`: the Redis image on `127.0.0.1:6379`. It runs the standalone specs.
- `single-auth`: the Redis image on `127.0.0.1:6379` with an ACL username and password. It runs the same standalone specs as `single-noauth` again with authentication. This duplication is on purpose. It protects against regressions in connection keys and credential merge. These regressions occur only when a config has auth options. The protection covers the entire command surface, not only the auth-specific specs.
- `cluster-auth`: the Redis image with two authenticated Cluster masters that have all slots assigned. It runs the topology specs and the cluster-prone command coverage that Redis 7.2 supports.
- `sentinel-auth`: the Redis image with three authenticated data nodes of Redis and three Sentinel processes. It runs the topology specs and the cluster-prone command coverage that Redis 7.2 supports.
- `valkey-noauth` and `valkey-auth`: the same standalone suite in full against Valkey, without and with authentication.
- `valkey-cluster-auth` and `valkey-sentinel-auth`: the topology suites against Valkey, not Redis. They use the same spec files. The Valkey Docker image has `redis-server`, `redis-cli` and `redis-sentinel` as symlinks to its own binaries, so the command and entrypoint need no change.
- `single-unix`: a temporary deployment with a Unix socket only. TCP is disabled (`port 0`). It proves the Unix socket transport of `redis-config` from end to end.
  - The socket file is in a host directory that `fs.mkdtemp` creates. The deployment mounts the directory with a bind mount. The runner removes the directory afterward. The repository does not contain it.
  - `test/deployments/single-unix/redis.conf` and `compose.yml` are a complete example of the general setup (`unixsocket`, `unixsocketperm` and a shared bind mount). The "Unix socket" section in the `redis-config` help text describes this setup.
- `memorydb`: optional topology specs for AWS MemoryDB when `MEMORYDB_ENABLED=1`.

Redis 8.10-only cases self-skip on Valkey. These are the bundled modules, new commands and command options, and ACL and argument-validation fixes. A `COMMAND INFO` check or a syntax probe in `test/helpers/capability.js` decides the skip. The audit that compares the `redis-command` datalist with `COMMAND LIST` expects an exact match. It self-skips on Valkey entirely, because Valkey does not bundle the modules of Redis.

Tests wait for events with deadlines (`/comms` status and debug records, MONITOR records, Redis replies). There are no sleeps or poll loops. The test pushes the data before the blocking read starts.

The topology specs are `redis_cluster_deployment_spec.js`, `redis_sentinel_deployment_spec.js`, `redis_unix_socket_deployment_spec.js` and `memorydb_deployment_spec.js`. They deploy many inject, node, check and debug chains at the same time through `test/helpers/topology.js`. `test/helpers/cluster-prone.js` has one case for each class of command (single key, multi-key in one slot, multi-key across slots, streams, blocking commands, transactions, Lua). The Sentinel failover case waits for the `+switch-master` event. `ioredis_v6_characterization_spec.js` checks the reply shapes through `redis-command` and records the ioredis behavior with direct clients.

To run the browser editor suite, use this command:

```bash
npm run test:playwright
```

The Playwright runner starts its own Docker deployment. The deployment has a standalone Redis without auth, a standalone Redis with auth and a two-node Redis Cluster with auth. Then the runner starts real instances of the Node-RED editor. It verifies these functions:

- `redis-config` JSON, env and cluster edits
- the Lua library-save metadata
- the visibility of the `redis-in` command field
- the initialization of the `redis-command` typedInput

If you do not set all `MEMORYDB_*` variables, the tests skip the MemoryDB editor coverage.

You can use the raw `node --test` command for targeted work when you started a compatible Redis yourself:

```bash
npm run test:node -- test/redis_in_spec.js
```

To run the full glob of spec files against a Redis that you started yourself, use this command:

```bash
npm run test:node:all
```

`test:node:all` passes `--test-concurrency=1`, so the spec files run one at a time. The files share one live Redis or Valkey server and change global server state (`CONFIG SET`, ACL users, `SLOWLOG`). With the default concurrent execution of files of `node:test`, these changes cause races.

The raw full glob includes the topology specs. The Cluster, Sentinel and MemoryDB specs skip themselves outside their own `REDIS_DEPLOYMENT`. The report shows them as skipped. The Unix socket spec skips if `REDIS_DEPLOYMENT=single-unix` and `REDIS_UNIX_SOCKET_PATH` are not set. `npm test` excludes all topology specs from standalone runs. It runs them only in their own deployment stage.

The standalone specs read the connection details from these variables:

- `REDIS_HOST`
- `REDIS_PORT`
- `REDIS_USERNAME`
- `REDIS_PASSWORD`

A test that needs a Redis that is not reachable or that does not answer correctly starts its own loopback peer on an ephemeral port. An example is the `redis-out` not-ready case, where the peer never answers the handshake. No extra address is necessary.

The Docker runner sets the good-host variables automatically for local deployments.

## Release profile check

Run this check on your machine before each release. Do not run it in CI.

1. Start a Redis. If it is not `127.0.0.1:6379`, set `REDIS_HOST` and `REDIS_PORT`.
2. Run `npm run profile`. It starts Node.js with `--expose-gc`. It takes approximately one minute.
3. Read the report. Each `FLAG` line is a failed threshold. If a flag is set, the exit code is 1.

The script (`scripts/profile.js`) starts real Node-RED children with `--expose-gc`. A Function node in the flow reads `process.memoryUsage()` after a forced GC. The script samples the memory between batches of 1,000 messages. The script uses no timers.

| Check                | What it measures                                                                                                                                                          | Threshold                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Package CPU share    | Share of non-idle CPU samples of the workload window in `redis.js` and `lib/`. Cases: `redis-command` (SET, GET), `redis-out` (RPUSH), `redis-in` (subscribe, xreadgroup) | At most 10 %                                                                                       |
| Leaks over redeploys | 200 redeploys of a flow with every node type: heap after GC, `CLIENT LIST` count, sockets of the child                                                                    | Heap growth below 5 MB. Counts return to the start value                                           |
| Memory under load    | Peak and after-GC heap and external, and peak rss, during the 10,000-message runs                                                                                         | Heap after GC grows less than 10 MB. External after GC grows less than 10 MB (two separate limits) |
| Large replies        | Sampled peak growth for a 10 MB string, a 100,000-element LRANGE and a 100 x 100 KB xreadgroup batch                                                                      | Node peak at most 1.5 times the direct ioredis growth                                              |

The thresholds are constants at the top of `scripts/profile.js`.

- Each message case runs in its own Node-RED child. A Function node in the child profiles each measured batch alone. It starts the profile before the batch and stops it when the batch ends, before any memory probe.
- The script does not profile the warm-up batch. It adds the samples of all batches and checks the total share. An empty batch profile fails the check. A flagged case keeps the profile of its last batch.
- The report also shows the message rate and the scaffold rate. The scaffold is a flow with no Redis node. The report also shows the time for each message above the scaffold.
- These numbers include the time of Node-RED and ioredis. They are for information. No threshold applies to them. This check measures only the code of this package.
- The script waits for the expected `connected` or `subscribed` statuses before it sends load. The redeploy check also fails in these cases:
  - The flow opens no connection.
  - `CLIENT LIST` or the child sockets do not return to the start value.
  - The listener counts of the `redis-instance` client increase.
- The script checks a large reply inside the child. The size must match, and the script reads the memory while the reply is live. The report calls this a sampled peak.
- The script reads the same reply through ioredis alone in the parent. It uses the largest of 3 runs, after a forced GC. This direct read is a baseline for the memory that ioredis itself allocates. The check compares the growth in the Node-RED flow (this package, message delivery and the sink Function) with that baseline.
- The payload ratio is for information only. ioredis and V8 need many times the payload bytes for a reply of small strings.
- If a memory check fails, the script runs that case again with `--heap-prof`. It also takes a heap snapshot before and after the run. It prints the kept paths and the constructors that grew most.
- To shorten a run, set `PROFILE_MESSAGES` or `PROFILE_REDEPLOYS` (positive integers). The Redis keys use a prefix for each run. The script deletes them at the end.

## AWS MemoryDB

The MemoryDB tests are opt-in and use environment variables only. Do not commit MemoryDB endpoints or credentials.

Necessary variables:

```bash
export MEMORYDB_ENABLED=1
export MEMORYDB_ENDPOINT="clustercfg.example.memorydb.region.amazonaws.com"
export MEMORYDB_PORT="6379"
export MEMORYDB_USERNAME="..."
export MEMORYDB_PASSWORD="..."
```

The MemoryDB `redis-config` simulation uses cluster mode with one startup node:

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

The runtime interprets `dnsLookupStrategy: "identity"` as the identity DNS lookup of ioredis. It enables TLS for the cluster connection.

## Test layout

This list can become incomplete. To confirm it, run `ls test/*_spec.js`.

Node behavior and lifecycle:

- `redis_in_spec.js` — `redis-in`: blocking pops, pub/sub, `xreadgroup`
- `redis_out_spec.js` — `redis-out`: `xadd`, `zadd` and list payload format
- `redis_command_spec.js` tests `redis-command` arguments, Params, the `SELECT` warning and Block mode. It also tests the "routes to its own config's DB" table for the command, out and Lua nodes.
- `redis_status_spec.js` — the real Node-RED harness. It tests the status for each node type, the `CLIENT KILL` reconnect and a join during a reconnect. It also tests a graceful close, an absent config, `maintNotifications` and the `POST /redis-config/test` route.
- `redis_closed_input_spec.js` — calls the input handlers of `redis-command`, `redis-out` and `redis-lua-script` after their close started. Node-RED never routes input to a stopped node, so this spec is the only test of that guard.
- `redis_connections_spec.js` — the connection registry: shared keys, reference counts, close
- `redis_status_slow_spec.js` — stalled-peer deadlines and bounded close (local only)
- `redis_instance_spec.js` — `redis-instance`: the client in the flow or global context, the context clear on close and the context-store rule. It starts one Node-RED child for each `contextStorage` layout. The settings are JSON, so the test cannot use a store module object from `require()`.
- `redis_credentials_spec.js` — the `redis-config` secret merge. Fake servers record the AUTH that each configuration sends (single, legacy, env, cluster, Sentinel). `GET /flows` shows no secret. One guarded auth case from end to end is in the auth stage.

Command-family coverage. All of these specs drive `redis-command` through `client.call`:

- `redis_command_matrix_spec.js` — the string, list, hash, set, sorted-set, hyperloglog, bit and geo families as one table on the real Node-RED harness. One deploy has one row for each argument shape, reply shape and specially dispatched command. A row for a command that the server does not have self-skips.
- `redis_command_matrix_server_spec.js` — the key, stream, server and Redis 8.10 and 8.12 command families on the real Node-RED harness. One deploy has one row for each argument shape or reply shape that `redis-command` produces.
  - The shapes include SCAN cursors, SORT, DUMP/RESTORE buffers, nested stream arrays and the lowercase `xread` and `xreadgroup` dispatch. They also include flat RESP3 maps (`XINFO`, `COMMAND DOCS`, `ACL GETUSER`, `FT.INFO`), Block-mode `TS.READ` and a Catch error.
  - A direct client seeds each row. The flow checks each row.
  - Rows for commands that the server does not have self-skip from `COMMAND INFO`, so Valkey skips them. These are the Array type, Vector Sets, `XNACK`, `MAXCOUNT` and `MAXSIZE`, the bundled modules and `BACKUP`.
  - `SLOWLOG GET` changes `slowlog-log-slower-than` and restores it in `finally`. `after()` deletes the `ACL` test user.
  - One more test redeploys while a Block-mode `XREAD` is blocked.
- `redis_lua_spec.js` — `redis-lua-script` on the real Node-RED harness. It tests these items:
  - Script mode (`EVAL`, `EVAL_RO`, stored `EVALSHA` and `EVALSHA_RO`, `NOSCRIPT` recovery)
  - Function mode (`FCALL`, `FCALL_RO`, "Function not found" recovery, one reload for many requests)
  - keys and ARGV
  - configuration and load-failure status
  - block mode (a `CLIENT LIST` proof of the dedicated connection)
  - a close during a load or during an `FCALL` in progress
  - the shared-connection status fan-out (`CLIENT KILL ID`)

  `MONITOR` shows the Redis commands that each node sends.

- `redis_command_datalist_spec.js` — compares the live `redis-command` datalist with `COMMAND LIST`. The deployed Redis supports commands that the datalist must suggest or name in `DATALIST_EXCLUSIONS`. The deployed Redis must support each suggestion.
  - This audit checks the current target. It self-skips when the server does not support `COMMAND LIST` (added in Redis 7.0) or when the server is Valkey. The command catalog of Valkey does not have the bundled modules of Redis. The audit does not check the compatibility floor.
- `ioredis_v6_characterization_spec.js` records the legacy reply shapes (before ioredis v6, equivalent to RESP2) for `HRANDFIELD WITHVALUES`, `VSIM WITHSCORES`, `XREAD` and `XREADGROUP`. It also covers the ten "sorted-set pair" commands of ioredis.
  - The tests send all of them through `redis-command` in uppercase. The editor saves and suggests this case.
  - In ioredis v6, these commands have case-sensitive argument and reply transformers. This file is the known-good baseline that the `CASE_SENSITIVE_TRANSFORM_COMMANDS` dispatch set in `lib/args.js` must continue to pass.
  - The `VSIM` case self-skips through `COMMAND INFO` when the server does not support Vector Sets.

Deployment topology coverage:

- `redis_cluster_deployment_spec.js` — tests Cluster auth, same-slot success, cross-slot failure, pub/sub, blocking list and Lua fallback. It also tests same-slot FCALL, read-only Lua and block-mode Script and Function execution.
  - It covers the cluster-prone commands of Redis 7.2 and `SUNIONCARD` and `SDIFFCARD` in the same slot and across slots. It covers the RESP3 `FT.SEARCH LIMIT` regression of Redis 8.10.
  - `valkey-cluster-auth` uses the same file, and `REDIS_DEPLOYMENT` selects it. The Redis 8.10-only cases self-skip there through a `COMMAND INFO` capability check.
- `redis_sentinel_deployment_spec.js` — tests Sentinel discovery and auth, pub/sub, blocking list, Lua, FCALL and read-only Lua.
  - It tests block-mode Script and Function with a `CLIENT LIST` proof of the dedicated connection on the discovered master. It tests failover and reconnect, and the cluster-prone commands of Redis 7.2.
  - `valkey-sentinel-auth` uses the same file, and `REDIS_DEPLOYMENT` selects it.
- `redis_unix_socket_deployment_spec.js` — tests the `single-unix` deployment with TCP disabled (`port 0`). It tests the connection-test endpoint of `redis-config` and a `redis-command` round trip over a Unix socket path.
- `memorydb_deployment_spec.js` — opt-in tests for AWS MemoryDB. It tests cluster, auth (JSON and env-var optionsType), same-slot, cross-slot and Lua.
  - It tests read-only Lua, FCALL and block-mode coverage when the engine supports functions. It tests the cluster-prone commands of Redis 7.2.

The block-mode proof on the server side counts `CLIENT LIST` entries by `connectionName`. It runs only in the standalone and Sentinel specs. The cluster config path cannot carry an ioredis `connectionName`. The block and shared connection keys in `RedisLua` do not depend on the topology. Cluster and MemoryDB therefore keep the block coverage at the execution level.

Helpers:

- `test/helpers/node-red.js` — the real Node-RED harness. It starts a Node-RED child process for each spec file and observes it through the admin API and `/comms`.
  - `deploy(flows, type)` deploys one flow set at a time. It ends when Node-RED logs that the flows started and announces the revision that `POST /flows` returned. A log of absent node types fails it at once.
  - `inject(id)` triggers an Inject node. `mark()` returns the current cursor. `waitFor(kind, predicate, { after, ms, sequence })` waits for a record that matches `predicate`. `waitFor` checks the history after the cursor first, then the events. The default cursor is the last successful deploy.
  - `sequence` is a list of predicates of the same kind. They must match in order before `predicate` counts. Example: `waitFor("status", isConnected, { sequence: [isReconnecting] })`.
  - `/comms` batches records for approximately 50 ms, so a record can arrive after `mark()`, but Node-RED emitted it before. Give each node a unique id in each test. When one node changes state two times, use `sequence`.
  - `stop()` ends every active `waitFor()` first. It sends SIGTERM and waits 20 s. It throws an error if it needed SIGKILL, because a killed process writes no coverage.
  - The harness replaced `node-red-node-test-helper`, which is no longer a dependency.
- `test/helpers/flows.js` — the flow builders for the harness. `flow()` puts nodes on a tab with x and y. The file also has `debug`, `inject`, `catchNode`, `complete` and `check`. `check` asserts inside the flow, because the Debug node encodes values again.
- `test/helpers/deployment.js` — the active config of standalone Redis and the direct clients
- `test/helpers/topology.js` — the batch cases (inject, node, check, debug and a Catch node) for the topology specs: `caseFlow`, `runSequence`, `runBatch`, `runPubsubBlocking`
- `test/helpers/cluster-prone.js` — one case for each class of command for Cluster, Sentinel and MemoryDB
- `test/helpers/capability.js` — `isCommandSupported(command)` (a `COMMAND INFO` check) and `isCallSyntaxSupported(args)`. The second function tries the call and treats a syntax error as "not supported". The command-family specs use them to self-skip test cases for Redis 8.10 only when they run against Valkey or an older Redis.

Browser editor coverage:

- `test/playwright/redis-editor.spec.js` — tests for the real Node-RED editor
- `test/playwright/helpers/node-red-editor.js` — the helpers for the launch and interaction of the Node-RED editor
- `test/deployments/playwright-editor/` — the Docker Compose deployment that `npm run test:playwright` uses

### Editor coverage gate

After the Playwright run, run `npm run test:playwright:coverage`. Each Playwright test records the V8 coverage of `resources/redis-editor.js` in `test-results/editor-coverage/`. The check script merges the files with `v8-to-istanbul`. It fails when lines are below 85 %. It also fails in these cases:

- No entry matches the scoped resource URL.
- The recorded source is not the current file.
- The entry has no ranges.

A self-check, `test/playwright/check-editor-coverage.test.js`, covers these failures and runs first. CI runs both steps in the editor job.

The last result is 94.8 % lines. The 423-line `COMMANDS` array is part of the total. These ranges are not covered:

- **Lines 29-30, 44:** the split of the primary password for Sentinel and non-object options. No test reaches these branches.
- **Lines 62-67:** the merge of `password` and `sentinelPassword` into Sentinel options. The tests cover the array, AWS and single-password paths.
- **Lines 48-49:** the guard branch for empty secrets. The editor has no trigger for this branch.
- **Lines 81-82:** invalid JSON in `parseSecrets`. The editor has no trigger for this branch.
- **Lines 87-88:** the empty-value fallback of `asNumber`. The editor has no trigger for this fallback.
- **Lines 110-115:** the plain `host:port` parse. The tests use the bracketed IPv6 form.
- **Lines 123-130:** the `formatEndpoint` branches. The AWS step does not reach these branches.
- **Lines 135-136:** the array guard of `cleanKnownSingleKeys`. The AWS step does not reach this guard.
- **Lines 176-177:** the copy of extra option keys in `cleanKnownSentinelKeys`. No test reaches this copy.
- **Lines 639-640:** the change back to Script mode with an unchanged Function template. No test reaches this change.
- **Lines 705-706:** the `module.exports` guard. It runs in Node.js, not in the browser.

## How the tests work

The behavioral specs use one pattern:

1. `startNodeRed()` in `before()` starts one real Node-RED child for the spec file.
2. `nr.deploy(flows)` deploys many chains (inject, node, check, debug) with unique ids at the same time.
3. The tests inject. Then they use `nr.waitFor(...)` for the debug, status and Catch records. They can also use direct Redis clients and MONITOR.
4. `after()` deletes the Redis keys that have a namespace and calls `nr.stop()`.

Each test key must have a namespace (`test:t4:<file>:`). Each test must clean its keys explicitly. Do not use `FLUSHDB` in shared tests. `SCRIPT FLUSH` is acceptable only when a test specifically tests the reload of the script cache.

The topology specs run one case for each class of command (see `test/helpers/cluster-prone.js`):

- single key
- multi-key in one slot
- multi-key across slots, where Cluster and MemoryDB expect CROSSSLOT
- streams
- blocking commands
- transactions (Sentinel only)
- Lua

## Regression strategy

When behavior changes, add or change the narrowest test in the related spec. The test must fail before the change and pass after it. If possible, extend a current spec. If you add, rename or remove a spec file, update this file.

## Change checklist

A change is complete when the runtime, editor, help text, tests, examples and docs agree. Check each item that your change touches.

- If runtime behavior changed, update the node section in `NODE_GUIDE.md`.
- If a connection id, a reference count or a shutdown path changed, update `ARCHITECTURE.md`.
- If user-visible behavior changed, update the help block in `redis.html` and add a `CHANGELOG.md` entry. Put changes to current flow behavior under **Breaking changes**.
- If you add a node type or a `defaults` field, update `README.md`.
- If you add, rename or remove a test file, update the layout list in this file.
- If a flow makes a pattern easier to find, add or update a file in `examples/`.
- After you edit a doc, run `npm run check:docs`.

On pre-commit, Husky runs `lint-staged` (Prettier on staged files) and then `npm test`. A Docker that is not installed or a failed deployment blocks the commit.

## Dependency audit

Run the two audits separately. Interpret them separately. A clean production audit does not mean a clean full audit.

```bash
npm audit --omit=dev   # the release acceptance gate: must be 0 vulnerabilities
npm audit               # informational: reports the tree of the development tools too
```

The important rules do not change between refreshes:

- `npm audit --omit=dev` must report **0 vulnerabilities**. `ioredis` is the only production dependency that this package ships. This audit is the release acceptance gate.
- The full `npm audit` reports findings that are reachable **only** through `devDependencies`. These packages build, run or format the repository. They are not in the published package.
- To confirm this, run `npm ls <package> --all`. Each entry must resolve under `node-red` (the editor, runtime and admin tools, with its bundled `npm`) or under `c8` (the coverage tool).

The counts change when new advisories are published. Treat the numbers below as a dated observation, not as an expected value. On **2026-12-11**, with `node-red@5.0.10`, `playwright@1.65.2`, `prettier@3.10.2`, `lint-staged@17.7.0`, `c8` and `ioredis@6.1.1` installed:

- `npm audit --omit=dev` reported **0 vulnerabilities**.
- The full `npm audit` reported **33 development-tree vulnerabilities** (24 moderate, 8 high, 1 critical). They are in the `node-red` tree (the `@node-red/*` packages and the bundled `npm` packages) and in the `c8` tree.

`node-red@5.0.10` is the latest release on npm, so no compatible upgrade resolves these findings. The fixes that `npm audit` suggests need `--force`. They downgrade `node-red` to a much older release. Do not apply them. Before each dependency refresh, check for a newer release that is not a major release.

Do not put these findings on an allowlist by severity or by dependency name in the config of the tools. This note records why the findings are not resolved. It is not a suppression.

If the advisory endpoint of the registry returns a transient error (`invalid json response body … /security/advisories/bulk`), try again. It is not a problem in the repository.
