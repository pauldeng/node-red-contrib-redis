# Node Guide

This guide describes the behavior of each node type. It also shows where to extend each node safely.

## `redis-config`

Purpose:

- Store the Redis options.
- Select the cluster mode.

Key implementation points:

- The editor uses typedInput for `options`.
- The runtime evaluates `options` with `optionsType`.
- The runtime verifies an env-string value. Then it parses the value as JSON if it can.
- In cluster mode, the runtime calls `new Redis.Cluster(options)`.
- The runtime treats a parsed option array as a list of Redis Cluster startup nodes. This applies also when the saved mode flag of the UI is old, from a JSON single-node configuration.
- The runtime takes `username`, `password`, and `tls` from the first cluster startup node with a username, a password, or a `tls` key. It passes them as ioredis `redisOptions`, so discovered cluster nodes use them. A node with `tls: false` also qualifies. Put all login and TLS settings on that node. A startup node keeps its own values.
- `dnsLookupStrategy: "identity"` on a cluster startup node enables identity DNS lookup and TLS. Use it for AWS MemoryDB and ElastiCache configuration endpoints.
- The Test connection button in the editor posts the current form values to an admin endpoint of the runtime. The endpoint creates a temporary client, connects, runs `PING` and expects `PONG`. Then it disconnects with `QUIT`. It does not add the client to the shared connection pool.
- The Test connection route sends only an allowlisted diagnostic: `success`, `code`, a fixed `message`, `response` (`"PONG"`), `roleVerified` (Sentinel), `durationMs` and `events` (names and times). It does not send the options, the error text or a stack. Its log line names the options source as `[env]` or `inline JSON`.
- The route answers in 10 s or less. It caps the ioredis timeouts, disables retries and closes the client at the deadline. A Sentinel test sends `ROLE` and fails if the role is not the expected role. For `slave-master`, both `slave` and `master` are correct.
- If `enableOfflineQueue` is `false` and the options have no `maintNotifications` value, the client builder sets `maintNotifications: "disabled"` (`withMaintNotificationsCompat` in `lib/connections.js`). This keeps the 3.x behavior on ioredis 6.1. A value that the user sets always wins.
- The editor opens a saved environment-variable config on the ConnString tab with the variable name selected. It opens a saved JSON config on the Connection tab.
- When an environment variable supplies the connection options, the Connection tab is read-only. It is editable again when you select JSON.
- Single mode has a **Transport** selector with the options TCP (default) and Unix socket. The selector applies to Single mode only. It is not available for Cluster, for Sentinel or with TLS.
- Sentinel mode has a **Role** select: Master (default, no `role` key), Replica (`"role": "slave"`), and Replica with master fallback (`"role": "slave-master"`). The role applies to all nodes of the config. By default, a replica rejects writes, so use a second config with Master for writers.
- Unix socket transport saves the options as `{path, username?, password?, db?}`. When you select TCP again, the editor removes the saved `path`, because ioredis gives `path` precedence over `host` and `port`.
- The Unix socket transport needs no change to the runtime or to the saved-flow schema. ioredis accepts `{path: "..."}` in `new Redis(options)`.
- `cleanKnownSingleKeys` in `resources/redis-editor.js` also removes `path` and `family`. A transport switch then leaves no old key.
- A non-empty path is necessary before you test or save. The editor recommends an absolute path, but it does not enforce it. A relative path causes a soft warning, not an error.
- The editor keeps a current `family` option for TCP when it opens or when you toggle the transport. It excludes `family` from the Unix socket options.
- The "Unix socket" section in the editor help text describes two tasks. The first task is to enable `unixsocket` and `unixsocketperm` on the Redis or Valkey server. The second task is to put the socket path in a container with a bind mount. Before you write on Unix sockets here or in `docs/TESTING.md`, read this section. The server-side setup is then in one place only.

Safe changes:

- clearer help text
- stricter validation
- better examples for JSON and env input

Be careful with:

- `optionsType`
- how the node parses env values
- the cluster option shape

Do not commit cloud Redis endpoints or credentials in tests, examples or docs.

Secret storage:

- In JSON mode, the editor extracts the passwords into a `text`-type `secrets` credential. The credential is encrypted and is not in `flows.json`. The runtime merges the passwords back into `options` (`mergeSecrets`). The editor merges them on load. `extractSecrets` (editor only) removes them when you save.
- The two `mergeSecrets` copies in `lib/args.js` and `resources/redis-editor.js` must stay the same.
- A legacy password that is in `options` continues to work, because the merge makes no change without a credential. It moves to the credential when you reopen and save the config.
- Secret extraction does not change `env` mode. The secret stays in the environment.

## `redis-in`

Purpose:

- Receive values from Redis or from blocking Redis commands.

Current command families:

- blocking list pops
- blocking sorted-set pops
- `subscribe`
- `psubscribe`
- `xreadgroup`

Message patterns:

- Pub/sub sends `topic` and `payload`.
- Pattern subscriptions also send `pattern`.
- Blocking pops send the Redis key as `topic`.
- `xreadgroup` sends `stream`, `messageId` and `payload`.
- The `xreadgroup` Topic is `<stream-key>:<id>`. The node splits it at the _final_ colon, because a stream ID does not contain a colon. The stream key can contain colons.
- A Topic with no colon, an empty stream key or an empty id is a configuration error (`node.error`, red status).

Payload rules:

- If `obj` is true, the node tries to parse JSON or field objects.
- If the parse fails, the node sends the raw values.
- If `obj` is true, `xreadgroup` returns an object map. If `obj` is false, it returns a flat field and value array.

Drain mode (blocking pops only):

- The config fields are `drain` (`"single"` or `"batch"`, default `"single"`) and `batchsize` (integer from 2 to 1000, default 100). A saved flow without them behaves as `"single"`.
- In `single` mode, the node sends one blocking command for each item.
- In `batch` mode, the node sends the item. Then it takes up to `batchsize - 1` more items from the same key with one non-blocking call (`lpop`, `rpop`, `zpopmin` or `zpopmax` with a count). It sends them in pop order. Then it blocks again.
- The node sends the first item at once. The follow-up call uses `node.topic`. It does not use the key in the reply, because that key has the ioredis `keyPrefix`.
- A full batch costs two round trips. A single item costs one extra call.
- The follow-up call needs ACL permission for `LPOP`, `RPOP`, `ZPOPMIN` and `ZPOPMAX`. `LPOP` and `RPOP` with a count need Redis 6.2 or later. Valkey supports them.
- If a follow-up call fails, the node logs `redis-in <command> follow-up <POP> error, retrying` and keeps the retry status. The node resets the status only after a follow-up call succeeds. An idle timeout does not reset it.
- `LPOP` and `RPOP` with a count reply with an array, or `null` for an empty list.
- `ZPOPMIN` and `ZPOPMAX` with a count reply with `[]` when the set is empty. Under legacy mapping, the reply is a flat `[member, score, ...]` array. Under `replyMapping: "resp3"`, the reply is a nested `[[member, score], ...]` array. The node accepts both (ioredis 6.1.1 and later).
- The batch is out of Redis before the node sends it. If the process crashes, if the node closes or if a follow-up reply is lost, the popped items are lost. In `single` mode, the risk is one item.
- After a reconnect, ioredis can send an unanswered pop again. A lost reply can then lose its items without a warning.
- An invalid `batchsize` is a configuration error (`node.error`, red `invalid batch size` status, no connection).

Recovery:

- The blocking loops (blpop, brpop, bzpop, xreadgroup) retry every error with a capped backoff (250 ms to 5 s, with jitter). They continue to run. Only a node close stops them.
- Each retry logs with `node.warn` and shows a yellow `retrying` status. A persistent failure (for example WRONGTYPE) stays visible and does not stop the node without a message.
- Pub/sub is not affected. ioredis subscribes again after a reconnect.
- The first `subscribe` or `psubscribe` waits for the `ready` event of the client before it sends the command. If the client is `ready`, it does not wait.
- This wait gives the same behavior when the config sets the ioredis option `enableOfflineQueue: false`. With that option, ioredis rejects a command that it receives before `ready`. If you do not set it, ioredis queues the command.
- The node starts a `lazyConnect` client explicitly before the wait.
- ioredis subscribes again after each reconnect that follows the first connection.

Shutdown rules:

- Always remove the listeners.
- Always clear the status.
- Use a forced disconnect for blocking shutdown.
- When the node closes, cancel any active retry backoff.

Before you edit, read these files:

- `../test/redis_in_spec.js`
- `../test/redis_status_spec.js`

## `redis-out`

Purpose:

- Write focused values to Redis.

Payload format:

- `xadd`
  - An object payload becomes flat field and value pairs.
  - The node passes an array payload through.
  - The node wraps a primitive payload as `["value", String(payload)]`.
- `zadd`
  - An object payload must be `{ score, member }`.
  - An array payload can be a flat `[score, member, ...]` array.
  - If `obj` is true, the node converts object members to JSON strings.
- List push operations accept plain payloads or JSON-string payloads, as `obj` sets.

Error behavior:

- The node waits for the write. `done()` resolves only after Redis acknowledges the write.
- If a write fails, the node calls `done(err)`. The message then reaches a `catch` node and has the errored mark.
- No write is fire-and-forget, so a failure cannot become an unhandled promise rejection.

Before you edit, read this file:

- `../test/redis_out_spec.js`

## `redis-command`

Purpose:

- Run generic Redis commands and return the result in `msg.payload`.

Behavior:

- `msg.topic` overrides the configured topic or key.
- When a message has `msg.payload`, it overrides the static params.
- The JSON typedInput supplies the static params.
- `block` forces a dedicated connection id. On shutdown, the node disconnects it by force. A command that blocks for an indefinite time then cannot delay a redeploy.
- Non-blocking (shared) connections use the **id** of the config node (`n.server`) as the pool key. They do not use the display name. Two config nodes that have the same name with the default name `"Local"` use independent clients.

`msg.payload` is an explicit argument only when `!== undefined && !== null`. This table shows the rules:

| `msg.payload`                               | Historical behavior                                                                                                                        | Current behavior                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `0`, `false`, `""`                          | dropped (`if (msg.payload)` truthiness bug). The node fell back to static Params or a bare or topic-only call                              | sent as the literal argument                                                                               |
| a truthy number (for example `5`) or `true` | ignored without a message because the dispatch `switch` had no `number` or `boolean` case. The node fell back to a bare or topic-only call | sent as the literal argument                                                                               |
| non-empty array                             | spread as arguments                                                                                                                        | unchanged                                                                                                  |
| non-empty plain object                      | passed as one argument so the command transforms of ioredis apply (for example `HSET` and `MSET` field-value pairs)                        | unchanged                                                                                                  |
| empty array `[]`                            | truthy but failed the `length > 0` check, so it suppressed Params without a message and contributed zero extra arguments                   | unchanged. It stays an explicit zero-argument payload                                                      |
| empty object `{}`                           | same as `[]`. It suppressed Params and added zero extra arguments                                                                          | unchanged. It stays an explicit zero-argument payload. The node does not convert it to `"[object Object]"` |
| `undefined`, `null`, or absent              | falls back to configured static Params                                                                                                     | unchanged                                                                                                  |

If the static Params contain invalid JSON, the node reports the error through `done(err)`. Before, it changed to a bare or topic-only call without a message.

Static Params contract. The node uses the static Params only when `msg.payload` is absent, `undefined` or `null`. Params is JSON that the node evaluates with `JSON.parse`. The parsed value sets the argument shape:

- A saved array expands into many arguments (the normal multi-argument form).
- A saved string, number or boolean is one argument. This includes the falsy values `0`, `false` and `""`.
- A saved `null` gives no static argument. The node does not send it, because ioredis converts a raw `null` to an empty-string argument on the wire. `null` continues to mean "no configuration".

Some commands have an argument transform or a reply transform in ioredis:

- the object-field and value argument transform for **HSET**, **MSET**, **HMSET** and **MSETNX**
- the legacy reply shape for **HRANDFIELD** `WITHVALUES`, **VSIM** `WITHSCORES`, **XREAD** and **XREADGROUP**
- the legacy reply shape for the ten "sorted-set pair" commands of ioredis (`ZDIFF`, `ZINTER`, `ZPOPMAX`, `ZPOPMIN`, `ZUNION`, `ZRANDMEMBER`, `ZRANGE`, `ZRANGEBYSCORE`, `ZREVRANGE`, `ZREVRANGEBYSCORE`)

These transforms apply for any letter case of the saved command. ioredis registers them only under the exact lowercase name. The node therefore changes the dispatch to lowercase for these eighteen command names only (`CASE_SENSITIVE_TRANSFORM_COMMANDS` in `lib/args.js`). The node sends every other command with the saved case. This includes **HGETALL**. The node bypasses the case-sensitive reply transformer of **HGETALL** on purpose, and returns a flat array instead of an object.

The **Command** field is a free-text input with a `<datalist>` of suggestions. The suggestions are from the command catalog of Redis 8.10. The catalog does not include the retired RedisAI, RedisGraph and RedisGears entries.

The datalist does not suggest administrative, replication, connection-lifecycle and destructive commands. Examples are `FLUSHALL`, `SHUTDOWN`, `QUIT`, `FT.DROPINDEX` and `BACKUP`. For the exact set and the reasons, see the `DATALIST_EXCLUSIONS` list in `../test/redis_command_datalist_spec.js`. Most of these commands have the `@admin` or `@dangerous` ACL category of the server.

The field accepts any command name, also a name that the datalist does not suggest. This includes:

- newer Redis commands (`INCREX`, `XNACK`, `HIMPORT`, `LMOVEM`, `BLMOVEM`, `SUNIONCARD`, `SDIFFCARD`, the Array family `AR*`, Vector Sets `V*`)
- bundled-module commands (`JSON.*`, `BF.*`, `CF.*`, `CMS.*`, `TOPK.*`, `TDIGEST.*`, `TS.*`, `FT.ALIASLIST`)

The node sends them with the same generic `client.call(command, ...)` dispatch. `redis_command_datalist_spec.js` runs a full-coverage check against `COMMAND LIST` of a live Redis 8.10. The datalist suggests each supported command, or the exclusion list contains it. The datalist suggests no unsupported command. The array is in `../resources/redis-editor.js`. A Playwright test checks that the editor renders exactly that array.

Redis 8.10 adds a seventh element to each **SLOWLOG GET** entry. This element is the total argument count of the original command. Redis can truncate the argument array in the fourth element, so the new count can be larger than that array. Redis 8.12 adds an eighth element. `redis-command` passes the server reply through without a change. Redis 4.0 through versions before 8.10 return six elements.

Use this node for:

- commands that `redis-out` does not model
- Redis modules and advanced commands
- stream commands that the tests exercise
- the `FUNCTION` and `SCRIPT` management subcommands (LOAD, LIST, FLUSH, EXISTS, KILL, and others). The `redis-lua-script` node only runs code.

Before you edit, read these files:

- `../test/redis_command_spec.js`
- `../test/redis_command_datalist_spec.js`
- `../test/redis_command_matrix_server_spec.js`
- `../test/redis_status_spec.js`

## `redis-lua-script`

Purpose:

- Run Lua scripts against Redis.

Behavior. The node resolves the command from `mode`, `stored` and `readonly`:

| mode     | stored | readonly | on ready                | on input     | recovery                                   |
| -------- | ------ | -------- | ----------------------- | ------------ | ------------------------------------------ |
| script   | no     | no       | —                       | `EVAL`       | —                                          |
| script   | no     | yes      | —                       | `EVAL_RO`    | —                                          |
| script   | yes    | no       | `SCRIPT LOAD`           | `EVALSHA`    | `NOSCRIPT` → `EVAL`                        |
| script   | yes    | yes      | `SCRIPT LOAD`           | `EVALSHA_RO` | `NOSCRIPT` → `EVAL_RO`                     |
| function | n/a    | no       | `FUNCTION LOAD REPLACE` | `FCALL`      | "function not found" → reload → retry once |
| function | n/a    | yes      | `FUNCTION LOAD REPLACE` | `FCALL_RO`   | "function not found" → reload → retry once |

- In Function mode, the editor holds the source of a Redis Functions library (`#!lua name=…`). The node sends `FUNCTION LOAD REPLACE` on each connection `ready`. In cluster mode it sends the command to all masters, so an `FCALL` that goes to any shard can resolve. An empty library source in Function mode is a configuration error.
- This node only runs code. The `FUNCTION *` and `SCRIPT *` management subcommands stay in `redis-command`.

Input rules:

- If `keyval > 0`, `msg.payload` must be an array.
- If `keyval` is 0, omit `payload` or send `null` or `[]` for zero `ARGV`. An array expands into `ARGV` entries. A scalar or a `Buffer` is one `ARGV`. The node rejects a plain object (`Payload is not Array`). It does not convert the object to `"[object Object]"`.
- The result is always in `msg.payload`.

Critical editor behaviors:

- The library type must stay `lua`.
- The extension must stay `.lua`.
- The checkbox metadata for `stored` and `block` must use explicit get and set functions.
- `mode` uses get and set, so Open Library applies the field visibility again.
- `fname` is necessary in Function mode. The editor `validate` function and a fail-fast check in the runtime enforce it.
- If an unchanged starter node changes to Function mode, the editor adds a valid `#!lua name=…` and `redis.register_function` template. It also sets the function name. The editor does not replace code that the user edited.

Before you edit, read these files:

- `../test/playwright/redis-editor.spec.js` (Lua editor and Library save/open)
- `../test/redis_status_spec.js`

## `redis-instance`

Purpose:

- Put a live Redis client into Node-RED context.

Behavior:

- The node stores the client in the `flow` context or the `global` context, as the configuration sets. The editor offers only these two values. The runtime uses `this.context()[node.location]`. `this.context()` has no `node` accessor.
- The node clears the stored reference when it closes.
- The node has the same lifecycle rules as the other nodes, in most cases.
- The client holds the merged Redis passwords. The node never stores it in a `localfilesystem` context store. It resolves the store as Node-RED does (the default store, or the store in a `#:(store)::` topic prefix).
- If the Topic has no store prefix, the default store is `localfilesystem`, and a built-in `memory` store exists, the node uses the first memory store. Read the client with `flow.get("<topic>", "<store>")` or `global.get(...)`, as the Context setting says.
- If there is no memory store, or the Topic prefix names (or resolves to) a `localfilesystem` store, the node shows a red status and stores nothing. Name a memory store in the Topic, or remove the prefix and configure a memory store.
- A custom store receives the client as it is.

Use cases:

- advanced Function-node logic
- custom Redis calls that the built-in nodes do not model

Be careful with:

- the names of the context locations
- the topic or key that is the context key
- the cleanup on close

## Editor guidance

Node icon (`icons/redis-logo.png`):

- The workspace shows **SVG icons in the full 30 px box**. It scales raster icons to 20 px or less and centers them. The icon must therefore stay a high-resolution PNG (512 px) to match the look of the palette. The vector source is `docs/assets/redis-logo.svg`.
- Do not put an `.svg` file with the same name next to the `.png` in `icons/`. Node-RED serves the SVG first. The oversized workspace icon then returns without a message.

When you add fields in `redis.html`:

- Use stable `defaults` names.
- Where possible, add validation in the editor.
- Keep the runtime fallback validation.
- Update the help text for new fields.
- Verify the typedInput setup and the hidden type fields.

## Example flows

Use the current example flows as the first source of user patterns:

- list queue
- priority queue
- pub/sub
- pattern subscription
- set/get
- Lua script
- Redis Functions (`FCALL`)
- `FUNCTION` and `SCRIPT` management through `redis-command`
- streams

If a new feature is hard to find, add or update one example flow.
