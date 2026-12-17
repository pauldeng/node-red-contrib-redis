# Changelog

This file documents all notable changes to this project. This project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [4.1.1] - 2026-12-18

No breaking changes.

### Fixed

- **TLS options are kept.** When you open and save a Single, Cluster, or AWS MemoryDB /
  ElastiCache config with TLS on, the editor keeps the saved `tls` object (for example `ca`
  and `servername`). Before, it replaced
  the object with `{}`, and a connection to a server with a private CA failed.
- **Lua Script and Function do not run twice.** Recovery starts only on the exact cache-miss
  reply of Redis or Valkey. Before, a script or function that returned its own error that
  started with `NOSCRIPT` or `ERR Function not found` ran a second time, and its writes
  occurred two times.
- **The JSON decides the Cluster flag.** If you change a Cluster array to one object in the
  JSON editor, the saved config is no longer a Cluster config. Before, the deploy failed.
- **Invalid JSON is not lost.** While the JSON options are not valid, the editor shows
  "Invalid JSON" and disables **Update** (**Add** for a new config). Before, the button saved
  the old options and did not tell you.
- **`zadd` needs a member.** A `redis-out` `zadd` payload of `{score}` without `member` goes
  to a Catch node. Before, Redis received the member `"undefined"`.

## [4.1.0] - 2026-12-16

No breaking changes.

### Added

- **Sentinel Role select.** The Sentinel form has a **Role** select with **Master** (default),
  **Replica**, and **Replica with master fallback** (`role: "slave-master"`). A config without
  a role key still connects to the master.
- Field hints and clearer labels in the editor: **Master name**, **Sentinel authentication**,
  **ConnString** tab, **Timeout (s)**, **Topic** hints for each **Method**, **Batch size**, the **redis-instance**
  **Topic**, and the **Lua** **Keys** field.
- Theme colors for the dark themes of the editor.
- Help for hard options: the reply format (RESP3 and `replyMapping`), `XREADGROUP` Topic IDs
  and pending replay, **Timeout**, **Drain** and **Batch size**, **Params**, **Block Commands**,
  **Stored Script**, **Function**, **Serialize payload**, and maintenance notifications.
- A status text table in `docs/TROUBLESHOOTING.md`.

### Changes

- `ioredis` is now 6.2.0.
- **Sentinel editor.** A Sentinel config that you open in 4.1.0 shows one shared Sentinel
  authentication group (username, password, TLS) in place of the fields for each endpoint. If
  you switch a config into Sentinel, the editor drops the old host, port, path, authentication,
  and TLS of the other mode. An endpoint `password` key is removed, because ioredis does
  not read it.
- The Sentinel editor keeps the saved options that it does not show (for example
  `username`, `tls`, and the `family` of an endpoint). It writes only the keys that it shows.
- **Test connection** accepts a master or a replica when the role is `slave-master`.

### Fixed

- Adding or removing a row in a list field updates the JSON at once. Before, **Done** right
  after a removal kept the row.
- Cluster rows keep their own saved options.
- The **Test connection** row no longer covers the fields of a tall Sentinel form.
- **Test connection** rejects malformed or empty JSON.
- The **Test connection** result clears on any change in the form, and the editor ignores a
  reply to an older test.
- Help text:
  - `redis-in` `XREADGROUP`: an unacknowledged entry is replayed on the next deploy only if the
    Topic ID is not `>`. With `>`, Redis does not deliver an unacknowledged entry again to the
    node. The help now says so. `XREADGROUP` does not set `msg.topic`.
  - The **Drain** sentence of `redis-in` was broken.
  - **Stored Script** tries `SCRIPT LOAD` at each connect and reconnect. On `NOSCRIPT`, a call
    retries with the matching `EVAL` command.
  - **Block Commands** gives the node its own client. Without it, the nodes share the client of
    the config node, not a pool. The list of blocking commands now has `BRPOPLPUSH`, `BZMPOP`,
    and `XREAD` or `XREADGROUP` with `BLOCK`.
  - A Cluster config takes `username`, `password`, and `tls` from the first startup node with a
    username, a password, or a `tls` key. Put all login and TLS settings on that node.
  - Docs: the `redis-instance` context store rule, the tested Redis and Valkey versions, the
    `SLOWLOG GET` element count, and the coverage numbers.

### Release profile

The release profile check (`npm run profile`) gave these numbers on Redis 8.12.2 and
Node.js 26. The check found no problem.

- Package CPU share: 0.8 % to 3.0 % for each case.
- Rate for each node, 10,000 messages (a flow with no Redis node: 166,667 messages each
  second):
  - `redis-command` `SET`: 36,101 messages each second.
  - `redis-command` `GET`: 39,526 messages each second.
  - `redis-out` `RPUSH`: 34,843 messages each second.
  - `redis-in` `subscribe`: 85,470 messages each second.
  - `redis-in` `xreadgroup`: 59,524 messages each second.
- Heap growth after garbage collection: 3.5 MB to 3.8 MB for each case. The limit is 10 MB.
- Large replies: 1.01 to 1.03 times the peak memory of ioredis alone.
- 200 redeploys: the heap changed by -0.4 MB. The Redis client count and the listener counts
  went back to their start values.

## [4.0.0] - 2026-12-11

### Breaking changes

- **Node.js 24 or later is necessary.** `engines.node` is now `>=24`. Node.js 22 users stay
  on 3.0.x.
- **`redis-instance` raw-client `call()` replies change shape for some uppercase command
  names.** With the default reply mapping (RESP3 with legacy mapping), ioredis 6.1 applies the
  legacy reply transform to some uppercase command names. This applies to stream-read,
  sorted-set pair, and `VSIM` commands. Examples are `client.call("XREAD", ...)`, `call("XREADGROUP", ...)`,
  `call("ZRANGE", ..., "WITHSCORES")`, and `call("HRANDFIELD", ..., "WITHVALUES")`. These
  replies now have the same shape as the replies of the lowercase methods (`client.xread()`).
  - **Migration:** remove the flow code that converts the old shape.
  - `protocol: 2` and `replyMapping: "resp3"` do not change. `HGETALL` does not change.
- **The database that an uppercase `SELECT` selects stays after a reconnect.** This applies to
  `SELECT` through `redis-command` (shared connection or Block mode) and to
  `client.call("SELECT", n)` on the `redis-instance` client. Version 3.x went back to the
  configured `db` after a reconnect. To set the database, use the `db` option of the config
  node, or use a second config node.
- **`redis-in` `xreadgroup` replays the pending list when the Topic id is not `>`.** For
  example, `stream:0` now sends each pending entry of the consumer one time, 100 at a time.
  Then it follows new entries with `>`. Before, the node sent the same pending entries again
  and again without a pause.
  - An entry that was deleted from the stream goes out with `payload: null` and
    `deleted: true`.
  - After you process an entry, send `XACK`. The stream example shows it.
  - The node replays an unacknowledged entry on the next deploy.
- **`redis-in` `xreadgroup` reads with `COUNT 100`.** Multiple consumers of one group now
  share a backlog in batches of 100. One consumer needs no change.
- **`redis-instance` does not store its client in a `localfilesystem` context store.** The
  client holds the merged Redis passwords, so Node-RED can write them to disk. The node
  resolves the store as Node-RED does.
  - If the default store is file-backed, the node uses the first built-in memory store.
  - If there is no memory store, the node shows a red status and an error.
  - The node also rejects a topic qualifier (`#:(name)::key`) that resolves to a file-backed
    store.
  - The node uses custom stores as resolved.
  - **Migration:** Add a memory store to `contextStorage`. Then read the client with
    `flow.get("<key>", "<store>")`. Remove a disk qualifier from the topic.
  - Delete a client key that 3.x wrote to a file store. The key stays on disk until you delete
    it.
- **The Test connection route of `redis-config` returns a fixed diagnostic.** The HTTP response
  and the Node-RED log hold only these fields:
  - `success`, `code`, and a fixed `message`
  - `response` (`"PONG"`) and `roleVerified` (Sentinel)
  - `durationMs` and event names with times

  This release removes the `options`, `error`, and `log` fields, so no password, URI, or server
  error text can appear. Only the editor of this package reads the route.

### Added

- `redis-in` with BLPOP, BRPOP, BZPOPMIN, or BZPOPMAX can drain in batches. Set **Drain** to
  _In batches_. Then set a **Batch size** from 2 to 1000 (default 100). The default, _One item
  per call_, does not change.
  - After the blocking command returns one item, the node calls `LPOP`, `RPOP`, `ZPOPMIN`, or
    `ZPOPMAX` one time on that key. It takes up to Batch size minus 1 more items.
  - The node sends the first item at once. Then it sends one message for each item.
  - A full batch costs two round trips, not one for each item.
  - The user needs ACL permission for the follow-up command.
  - `LPOP` and `RPOP` with a count need Redis 6.2 or later. Valkey supports them.
  - Batch mode removes the items from Redis before the node sends them. The node loses those
    items if Node-RED stops or crashes first, or if the follow-up reply is lost.
  - After a reconnect, ioredis can send an unanswered pop again. A lost reply can then lose its
    items without a warning.
- Add `examples/redis-instance.json`. It stores the client in global context. A function node
  uses it.
- The editor code is now in `resources/redis-editor.js`. `redis.html` loads it with a script
  tag. The package includes the new `resources` folder.
- Password inputs in the `redis-config` editor now have `autocomplete="new-password"`.
- The `redis-command` suggestion list includes the 14 commands that Redis 8.12 adds:
  - `BITRANGEINTARRAY`
  - `BZMOVE`
  - `SADDEX`
  - `SEXPIRE`
  - `SEXPIREAT`
  - `SEXPIRETIME`
  - `SPERSIST`
  - `SPEXPIRE`
  - `SPEXPIREAT`
  - `SPEXPIRETIME`
  - `SPTTL`
  - `STTL`
  - `ZMOVE`
  - `ZMOVEMEMBER`
- `redis-in` `subscribe` and `psubscribe` show a `subscribed` status after Redis accepts the
  subscription.
- The help text lists `BZMOVE` as a blocking command. Use Block mode with it.
- `BLESS` is not in the list because its `SET` and `CLEAR` subcommands are dangerous.
- `redis-command` shows one warning for each node and deploy when a node on the shared
  connection sends `SELECT`. The command changes the database for every node on that Redis
  config. The command still runs. Block mode does not show the warning. The help text gives the
  alternatives.

### Changes

- **Release assets.** The release workflow attaches the published `.tgz` and its `SHA256SUMS`
  file to the GitHub release. CI checks the package contents. It installs the tarball into a
  clean Node-RED 5 with npm 11 and npm 12. The workflows pin actions to commit SHAs. The
  maintainer updates the pins, the images, and the dependencies by hand. No scheduled job
  runs.
- **One set of status listeners for each connection.** Nodes that share a Redis connection no
  longer add five listeners each. The client keeps the default listener limit, so a real
  listener leak shows a warning.
- `ioredis` is now 6.1.1.
- **Integer precision.** Integer replies up to 2^53-1 (9007199254740991) are now exact.
  ioredis 6.0 returned 9007199254740992 for this value. Larger values still round. For
  example, `INCRBY` from 9007199254740992 by 1 returns 9007199254740992. To get exact strings,
  set `stringNumbers: true` in the connection options.
- Redis 8.12 adds an eighth element to each `SLOWLOG GET` entry. `redis-command` returns the
  server reply without a change.
- `redis-command` parses its configured Params one time, when the node starts. A parse error
  still appears only when a message uses Params.
- The test connection ends within 10 seconds in every topology. It limits `connectTimeout`,
  `commandTimeout`, `sentinelCommandTimeout`, `disconnectTimeout`, and `slotsRefreshTimeout`.
  It does not try again.
- A Sentinel test sends `ROLE` and fails when the role is not the requested role. The editor
  shows "connected, role not verified" when `ROLE` is not available.
- If you set `enableOfflineQueue: false` and no `maintNotifications` value, the
  connection sets `maintNotifications: "disabled"`. This keeps the 3.x behavior on ioredis 6.1.
  To use maintenance notifications, set `maintNotifications` yourself.

### Fixed

- `redis-in` sends no message and sets no status after the node closed. This is also true when
  a reply arrives late.
- `redis-in` `xreadgroup` with an invalid or absent Topic reports the error before it opens a
  connection. Before, an absent Topic threw a `TypeError` and an invalid Topic kept a
  connection.
- `redis-in` blocking commands use `0` when Timeout is absent. A negative or non-numeric
  Timeout shows an `invalid timeout` status. Before, an absent Timeout made every command
  fail and try again without end.
- The backoff between tries of `redis-in` uses a cancellable timer. Close stops it at once.
- `redis-in` `xreadgroup` works with `replyMapping: "resp3"` in the connection options.
  Before, the node did not read the object reply and sent no messages.
- `redis-lua-script` starts no recovery and reports no status or error after it closes. An
  input that arrives during close is dropped without an error. The node
  ignores a `FUNCTION LOAD` or `SCRIPT LOAD` that finishes after close.
- `redis-out` `xadd` flattens a large object payload in linear time.
- `redis-instance` clears its context key on close only when the key holds its own client. A
  partial redeploy does not remove the client of another instance.
- Close stays bounded (2 seconds) when `QUIT` does not reply on a half-open connection. This is also
  true with a large `disconnectTimeout`.
- An error message for invalid JSON options or a missing environment variable does not show
  part of the value or the variable name. The Test connection log names the source as `[env]`.
- `redis-config` finds an environment variable of any name again, such as `REDIS.OPTIONS`.
  An earlier build of this release rejected names that are not plain identifiers.
- `redis-command`, `redis-out` and `redis-lua-script` send no message, raise no error and
  trigger no Complete node after they close. This is also true when a Redis reply arrives late.
- `redis-lua-script` stops a `FUNCTION LOAD` wait after 10 seconds or at close.
- `redis-in` batch drain shows `retrying` instead of `connected` while the follow-up pop still
  fails. A failed blocking pop or a reconnect does not change this.
- The editor of `redis-in` rejects a negative or non-numeric Timeout for blocking pops, as the
  runtime does. An empty Timeout, `0` and a `${ENV}` reference stay valid. The Timeout field
  keeps a saved `${ENV}` reference.

### Release profile

The release profile check (`npm run profile`) gave these numbers on Redis 8.12.2 and
Node.js 24. The check found no problem.

- Package CPU share: 0.8 % to 1.7 % for each case.
- Rate for each node, 10,000 messages (a flow with no Redis node: 135,135 messages each
  second):
  - `redis-command` `SET`: 28,090 messages each second.
  - `redis-command` `GET`: 29,412 messages each second.
  - `redis-out` `RPUSH`: 26,385 messages each second.
  - `redis-in` `subscribe`: 61,728 messages each second.
  - `redis-in` `xreadgroup`: 45,249 messages each second.
- Heap growth after garbage collection: 3.5 MB to 3.8 MB for each case. The limit is 10 MB.
- Large replies: 1.00 to 1.04 times the peak memory of ioredis alone.
- 200 redeploys: the heap changed by -0.5 MB. The Redis client count and the listener counts
  went back to their start values.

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
