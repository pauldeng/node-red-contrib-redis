# Changelog

All notable changes to this project are documented here. This project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Breaking changes

- **Node.js 24 or later is necessary.** `engines.node` is now `>=24`. Node.js 22 users stay
  on 3.0.x.
- **`redis-instance` raw-client `call()` replies change shape for some uppercase command
  names.** With the default reply mapping (RESP3 with legacy mapping), ioredis 6.1 applies the
  legacy reply transform to uppercase names of the stream-read, sorted-set pair, and `VSIM`
  commands, for example `client.call("XREAD", ...)`, `call("XREADGROUP", ...)`,
  `call("ZRANGE", ..., "WITHSCORES")`, and `call("HRANDFIELD", ..., "WITHVALUES")`. These
  replies now have the same shape as the lowercase methods (`client.xread()`). Remove flow
  code that converts the old shape. `protocol: 2` and `replyMapping: "resp3"` do not change.
  `HGETALL` does not change.
- **The database that an uppercase `SELECT` chooses stays after a reconnect.** This applies to
  `SELECT` through `redis-command` (shared connection or Block mode) and to
  `client.call("SELECT", n)` on the `redis-instance` client. 3.x went back to the configured
  `db` after a reconnect. Set the database with the `db` option of the config node, or use a
  second config node.
- **`redis-in` `xreadgroup` replays the pending list when the Topic id is not `>`.** For
  example `stream:0` now sends each pending entry of the consumer once, 100 at a time, then
  follows new entries with `>`. Before, the node sent the same pending entries again and
  again without a pause. An entry that was deleted from the stream goes out with
  `payload: null` and `deleted: true`. Add `XACK` after the processing (the stream example
  shows it); an unacknowledged entry is replayed on the next deploy.
- **`redis-in` `xreadgroup` reads with `COUNT 100`.** Competing consumers of one group now
  share a backlog in batches of 100. One consumer needs no change.
- **`redis-instance` does not store its client in a `localfilesystem` context store.** The
  client holds the merged Redis passwords, and Node-RED would write them to disk. The node
  resolves the store as Node-RED does. With a file-backed default store, it uses the first
  built-in memory store. With no memory store, it shows a red status and an error. A topic
  qualifier (`#:(name)::key`) that resolves to a file-backed store is refused too. Custom stores
  are used as resolved. Migration: add a memory store to `contextStorage` and read the client
  with `flow.get("<key>", "<store>")`. Remove a disk qualifier from the topic. Delete a client
  key that 3.x already wrote to a file store, because it stays on disk until you delete it.
- **The `redis-config` Test connection route returns a fixed diagnostic.** The HTTP response
  and the Node-RED log hold only `success`, `code`, a fixed `message`, `response` (`"PONG"`),
  `roleVerified` (Sentinel), `durationMs`, and event names with times. The `options`, `error`,
  and `log` fields are removed, so no password, URI, or server error text can leak. Only the
  editor of this package reads the route.

### Added

- `redis-in` with BLPOP, BRPOP, BZPOPMIN or BZPOPMAX can drain in batches. Set **Drain** to
  _In batches_ and set a **Batch size** from 2 to 1000 (default 100). After the blocking
  command returns an item, the node takes up to batch size minus 1 more from the same key with
  one `LPOP`, `RPOP`, `ZPOPMIN` or `ZPOPMAX` call. It sends the first item at once, then one
  message for each item. A full batch costs two round trips, not one for each item. The
  default, _One item per call_, does not change. The user needs ACL permission for the
  follow-up command. `LPOP` and `RPOP` with a count need Redis 6.2 or later (Valkey supports
  them). Batch mode removes the items from Redis before the node sends them. If Node-RED
  stops or crashes first, or the follow-up reply is lost, those items are lost. After a reconnect, ioredis can send an unanswered pop again, so a lost reply can lose its items without a warning.
- Add `examples/redis-instance.json`. It stores the client in global context. A function node
  uses it.
- The editor code is now in `resources/redis-editor.js`. `redis.html` loads it with a script
  tag. The package includes the new `resources` folder.
- Password inputs in the `redis-config` editor now have `autocomplete="new-password"`.
- The `redis-command` suggestion list includes the 14 commands that Redis 8.12 adds:
  `BITRANGEINTARRAY`, `BZMOVE`, `SADDEX`, `SEXPIRE`, `SEXPIREAT`, `SEXPIRETIME`, `SPERSIST`,
  `SPEXPIRE`, `SPEXPIREAT`, `SPEXPIRETIME`, `SPTTL`, `STTL`, `ZMOVE`, `ZMOVEMEMBER`.
- `redis-in` `subscribe` and `psubscribe` show a `subscribed` status after Redis accepts the
  subscription.
- The help text lists `BZMOVE` as a blocking command. Use Block mode with it.
- `BLESS` is not in the list because its `SET` and `CLEAR` subcommands are dangerous.
- `redis-command` warns one time for each node and deploy when a node on the shared
  connection sends `SELECT`, because the command changes the database for every node on that
  Redis config. The command still runs. Block mode does not warn. The help text gives the
  alternatives.

### Changes

- **Release assets.** The release workflow attaches the published `.tgz` and its `SHA256SUMS`
  file to the GitHub release. CI checks the package contents and installs the tarball into a
  clean Node-RED 5 with npm 11 and npm 12. Workflow actions are pinned to commit SHAs. The
  maintainer updates the pins, the images and the dependencies by hand; no scheduled job runs.
- **One set of status listeners for each connection.** Nodes that share a Redis connection no
  longer add five listeners each, and the client keeps the default listener limit, so a real
  listener leak shows a warning.
- `ioredis` is now 6.1.1.
- **Integer precision.** Integer replies up to 2^53-1 (9007199254740991) are now exact.
  ioredis 6.0 returned 9007199254740992 for this value. Larger values still round: `INCRBY`
  from 9007199254740992 by 1 returns 9007199254740992. Set `stringNumbers: true` in the
  connection options to get exact strings.
- Redis 8.12 adds an eighth element to each `SLOWLOG GET` entry. `redis-command` returns the
  server reply without a change.
- `redis-command` parses its configured Params one time, when the node starts. A parse error
  still appears only when a message uses Params.
- The test connection ends within 10 seconds in every topology. It caps `connectTimeout`,
  `commandTimeout`, `sentinelCommandTimeout`, `disconnectTimeout`, and `slotsRefreshTimeout`,
  and it does not retry.
- A Sentinel test sends `ROLE` and fails when the role is not the requested role. The editor
  shows "connected, role not verified" when `ROLE` is not available.
- With `enableOfflineQueue: false` and no `maintNotifications` value, the connection sets
  `maintNotifications: "disabled"`. This keeps the 3.x behavior on ioredis 6.1. Set
  `maintNotifications` yourself to use maintenance notifications.

### Fixed

- `redis-in` sends no message and sets no status after the node closed, also when a reply
  arrives late.
- `redis-in` `xreadgroup` with an invalid or absent Topic reports the error before it opens a
  connection. Before, an absent Topic threw a `TypeError` and an invalid one kept a connection.
- `redis-in` blocking commands treat an absent Timeout as `0`. A negative or non-numeric
  Timeout shows an `invalid timeout` status. Before, an absent Timeout made every command
  fail and retry without end.
- The retry backoff of `redis-in` uses a cancellable timer, and close stops it at once.
- `redis-in` `xreadgroup` works with `replyMapping: "resp3"` in the connection options.
  Before, the node did not read the object reply and sent no messages.
- `redis-lua-script` starts no recovery and reports no status or error after it closes. An
  input that arrives during close fails with "redis-lua-script node is closed". A
  `FUNCTION LOAD` or `SCRIPT LOAD` that finishes after close is ignored.
- `redis-out` `xadd` flattens a large object payload in linear time.
- `redis-instance` clears its context key on close only when the key holds its own client. A
  partial redeploy does not remove the client of another instance.
- Close stays bounded (2 seconds) when `QUIT` stalls on a half-open connection, also with a
  large `disconnectTimeout`.
- An invalid JSON options value or an invalid environment variable name does not show part of
  the value in an error message.

## [3.0.0] - 2026-08-09

Major dependency and protocol upgrade: ioredis v6 with RESP3 as the default wire protocol,
Redis 8.10 as the primary test target, and a Unix socket transport option. Read the
**Breaking changes** section before upgrading.

### Breaking changes

- **`ioredis` is now v6.** RESP3 is the default wire protocol between this package and Redis;
  ioredis's default `legacy` reply mapping keeps existing Node-RED payload shapes stable (see
  Fixed, below, for the dispatch-side half of that). `redis-instance` exposes the ioredis v6
  client, a deliberate semver-major change to the raw client this package hands out.
- **Redis 8.10 expands each `SLOWLOG GET` entry from six to seven elements.** The added final
  element is the original command's total argument count, which can exceed the length of
  Redis's truncated argument array. `redis-command` preserves this server-native reply.
- **Redis 8.10 tightens three argument/ACL checks.** `SORT`, `GEORADIUS`,
  `GEORADIUSBYMEMBER`, `XREAD`, and `XREADGROUP` now correctly enforce ACL key patterns (a
  previous version's permission bypass on these five commands is fixed); `SET` now rejects
  mutually exclusive `NX`/`XX`/`IF*` option combinations instead of accepting them; and
  `VADD ... CAS SETATTR` now records the correct attribute count. `redis-command` surfaces
  these server-native errors and results unchanged — a flow that relied on the old, looser
  behavior may now see a `NOPERM` or `ERR syntax error` it didn't before.

### Added

- Redis `8.10` is now the primary, tested target across every deployment in the test matrix
  (previously Redis 8.8 for standalone, Redis 7.2 for Cluster/Sentinel). Both Redis and Valkey
  are now tested at their current `latest` release across every deployment shape (standalone
  no-auth/auth, Cluster, Sentinel) — there is no pinned minimum-supported-version matrix.
- A temporary, Unix-socket-only deployment (`single-unix`, TCP disabled) now exercises the
  `redis-config` Unix socket transport end-to-end: the connection-test endpoint and a normal
  `redis-command` round-trip over the socket path, in addition to the existing editor-level
  Playwright coverage.
- `redis-command` suggests ten new Redis 8.10 command roots: `HIMPORT`, `LMOVEM`, `BLMOVEM`,
  `SUNIONCARD`, `SDIFFCARD`, `FT.ALIASLIST`, `TS.NRANGE`, `TS.NREVRANGE`, `TS.READ`, and
  `TS.QUERYLABELS`. `BACKUP` is deliberately excluded from suggestions — every subcommand but
  `HELP` is ACL `@admin`/`@dangerous` — but remains fully callable via the free-text command
  field.
- `redis-config` **Single** mode gains a **Transport** selector: **TCP** (the default,
  unchanged) or **Unix socket**. Unix socket serializes as `{path, username?, password?, db?}`
  and removes stale `host`/`port`/`family`/`tls`; switching back to TCP removes the saved
  `path`, since ioredis gives it precedence over `host`/`port`. Scoped to local standalone
  Single connections only — not offered for Cluster, Sentinel, or alongside TLS. No runtime or
  saved-flow schema change was needed; ioredis already accepts `{path: "/path/to/redis.sock"}`.
  Empty socket paths cannot be tested or saved, and existing TCP `family` options survive
  opening the editor or temporarily switching transports.

### Fixed

- `redis-command`'s uppercase-dispatch normalization (previously scoped to
  `HSET`/`HMSET`/`MSET`/`MSETNX`) now also covers `HRANDFIELD`, `VSIM`, `XREAD`, `XREADGROUP`,
  and the ten ioredis "sorted-set pair" commands (`ZDIFF`/`ZINTER`/`ZPOPMAX`/`ZPOPMIN`/
  `ZUNION`/`ZRANDMEMBER`/`ZRANGE`/`ZRANGEBYSCORE`/`ZREVRANGE`/`ZREVRANGEBYSCORE`). ioredis v6
  registers these commands' RESP3-to-legacy reply mapping under the exact lowercase spelling
  only; without this, their replies would have silently switched from the pre-v6 flat
  `[member, score, ...]` array shape to RESP3's native nested pairs whenever the editor's
  suggested uppercase spelling was saved. `HGETALL` remains a deliberate exception — its
  case-sensitive reply transformer is still bypassed, so it keeps returning a flat array.
- `redis-in` `subscribe`/`psubscribe` now wait for the client's `ready` event before issuing
  the initial SUBSCRIBE/PSUBSCRIBE (immediately if already `ready`). Previously, a config with
  ioredis's `enableOfflineQueue: false` could reject that very first command because it was
  sent before the client was ready, permanently failing to subscribe. A `lazyConnect` client
  is started explicitly before waiting for `ready`. Every reconnect after the first is
  unaffected — ioredis's own re-subscription already covers it.
- `redis-command` nodes with **Block Commands** enabled now force-disconnect their dedicated
  client during shutdown instead of waiting for the graceful-QUIT fallback timeout behind an
  indefinitely blocked command.

## [2.0.0] - 2026-07-26

First release since `1.4.0`. Read the **Breaking changes** section before upgrading: existing
flows keep working, but several nodes now surface errors that previous versions discarded.

### Breaking changes

- **Node-RED 5 and Node.js 22.9 are now required.** `package.json` declares
  `engines.node >= 22.9` and `node-red.version >= 5.0.0`, so the palette will not offer this
  release to older installs. These are the versions the test matrix actually exercises;
  Node-RED 4 is untested rather than known-broken.
- **`redis-out` now reports write failures.** Writes are awaited and errors are passed to
  `done()`, so a `WRONGTYPE`, an ACL denial, or a lost connection reaches the node's error
  path and can be handled by a _catch_ node. Previous versions discarded these silently, so
  flows that appeared to succeed may now log errors that were always happening.
- **Shared connections are keyed by config-node id, not display name.** Two `redis-config`
  nodes that happened to share a name — the common case, since `Local` is the default —
  previously collapsed onto one client, silently pointing some nodes at the wrong server or
  database. Nodes that were incorrectly sharing a connection now get the correct one.
- **`redis-command` argument handling is explicit about falsy values.** A `msg.payload` of
  `0`, `false`, or `""` is now sent as a real argument instead of being dropped. An empty
  array or empty object means "no extra arguments". A saved `Params` of `null` contributes no
  argument. Malformed `Params` JSON is reported as an error instead of being silently ignored.
- **`redis-lua-script` with Keys=0 no longer invents an empty ARGV.** An absent or `null`
  `msg.payload` contributes zero `ARGV` entries (previously one empty string). A non-array
  object payload is rejected with `Payload is not Array` instead of being coerced to the
  literal `"[object Object]"`. A scalar or `Buffer` payload is still sent as a single `ARGV`.
- **`redis-in` `xreadgroup` splits its Topic at the last colon.** `<stream-key>:<id>` now
  allows colons inside the stream key (`app:events:log:>`). Single-colon topics behave exactly
  as before.
- **`HSET`/`MSET`/`HMSET`/`MSETNX` accept object payloads regardless of saved letter case.**
  Every other command, including `HGETALL`, is sent with the case that was saved; uppercase
  `HGETALL` therefore returns a flat array rather than an object. See `docs/NODE_GUIDE.md`.
- **`async` is no longer a dependency.** `ioredis` is now the only production dependency.

### Added

- `redis-in`: `XREADGROUP` support for stream consumer groups, with `groupname`/`consumername`
  fields and optional JSON field mapping.
- `redis-in`: blocking consumers (`BLPOP`/`BRPOP`/`BZPOPMIN`/`BZPOPMAX`/`XREADGROUP`)
  auto-recover from transient errors using capped exponential backoff with jitter, and exit
  promptly on redeploy.
- `redis-in`: a refused `SUBSCRIBE`/`PSUBSCRIBE` (for example an ACL user without pubsub
  access) is now reported through the node's error path and shown as a red status. Earlier
  versions left the node green and permanently silent.
- `redis-lua-script`: a failed stored `SCRIPT LOAD` (for example a Lua compile error) is
  reported through `node.error`, matching Function-mode `FUNCTION LOAD` failure reporting.
- `redis-lua-script`: **Function mode** — treats the editor content as a Redis Functions
  library, runs `FUNCTION LOAD REPLACE` on deploy and reconnect, and invokes a registered
  function with `FCALL`. Cluster deployments load on every master, and a library flushed out
  of band is reloaded once and retried, with concurrent reloads coalesced into one load.
- `redis-lua-script`: **Read-only** option selecting `EVAL_RO`/`EVALSHA_RO`/`FCALL_RO`.
- `redis-lua-script`: **Stored Script** option using `SCRIPT LOAD` plus `EVALSHA`, with
  automatic `EVAL` fallback when Redis reports `NOSCRIPT`.
- `redis-config`: Cluster, Sentinel, and AWS (MemoryDB/ElastiCache) connection modes with
  provider auto-detection, a redesigned editor that keeps the form and the JSON in sync, and
  an option to read connection options from an environment variable.
- `redis-config`: a **Test connection** button that runs a real `PING` and returns a verbose,
  credential-redacted log.
- `redis-config`: passwords are stored in an encrypted `secrets` credential instead of
  `flows.json`. A legacy password embedded in `options` keeps working and migrates to the
  credential the next time the config is opened and saved.
- Real connection status (`connected`/`connecting`/`reconnecting`/`disconnected`) on every
  node type, and graceful `QUIT` on shutdown for non-blocking connections.
- Example flows under `examples/` for pub/sub, list queues, priority queues, streams, Lua
  scripts, and Redis Functions.
- A Docker-managed test matrix (`npm test`) covering standalone with and without auth,
  Cluster, Sentinel, and opt-in AWS MemoryDB, plus a real-browser editor suite
  (`npm run test:playwright`).

### Fixed

- `redis-lua-script` used an unresolved `n.server` as its connection id, collapsing every
  non-blocking Lua node onto a single pool key.
- Blocking `redis-in` connections queued `QUIT` behind an in-flight command on shutdown and
  never released the socket; they now disconnect immediately.
- Monaco editor model leak when reopening a `redis-lua-script` node.
- JSONata evaluation of environment-variable options in `redis-config`.
- `redis-in` editor fields now show and hide correctly for the selected command, and
  `groupname`/`consumername` are validated as required for `xreadgroup`.
- Deprecated jQuery `.size()` call and several incorrect or missing editor labels and icons.

### Security

- Passwords are kept out of `flows.json` (see Added, `redis-config`).
- **Known issue:** a password embedded in a Redis connection **URL**
  (`redis://user:pass@host`) is not redacted by the connection-test error path, so it can
  appear in the `/redis-config/test` response and in the Node-RED log. Object-form options
  (`{"password": "…"}`) are redacted correctly. Prefer object-form options, or a `secrets`
  credential, when the log destination is not trusted.

### Packaging

- The published tarball is restricted to `redis.js`, `redis.html`, `icons/`, `examples/`, and
  the README assets — tests, deployment infrastructure, and agent/development docs are no
  longer shipped.
