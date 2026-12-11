# Architecture

This package is a classic Node-RED node module with one runtime entry file (with helpers in `lib/`), one editor/help file, and one editor script.

## Code map

| File                        | Owns                                                                                                                                                     |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redis.js`                  | The Node-RED entry point. Node constructors: `RedisConfig`, `RedisIn`, `RedisOut`, `RedisCmd`, `RedisLua`, `RedisInstance`.                              |
| `lib/connections.js`        | The connection registry (`createConnections`: `getConn`, `disconnect`, status fan-out), `gracefulQuit`, client builders, `withMaintNotificationsCompat`. |
| `lib/diagnostics.js`        | The `POST /redis-config/test` route (`registerDiagnostics`, `testRedisConnection`).                                                                      |
| `lib/args.js`               | Pure helpers: `evaluateConnectionOptions`, `mergeSecrets`, `parseSecrets`, `dispatchCommandName`, `xaddFields`, `toPairs`.                               |
| `redis.html`                | Editor node definitions (`defaults`, typedInput wiring), form templates, help text.                                                                      |
| `resources/redis-editor.js` | Shared editor helpers: command list, secrets merge and extract, endpoint and option helpers, Lua templates and library fields.                           |
| `package.json`              | Node-RED registration, scripts, the `files` allowlist.                                                                                                   |
| `examples/`                 | Example flows.                                                                                                                                           |

Find a symbol with `grep -n "function RedisLua" redis.js`. Do not rely on line numbers.

Where to read by feature:

| Feature                           | Runtime                      | Editor             | Tests                                                                                                         |
| --------------------------------- | ---------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------- |
| Config and options                | `RedisConfig`, `lib/args.js` | `redis-config`     | `test/redis_credentials_spec.js`                                                                              |
| Blocking inputs, pub/sub, streams | `RedisIn`                    | `redis-in`         | `test/redis_in_spec.js`                                                                                       |
| Write commands                    | `RedisOut`                   | `redis-out`        | `test/redis_out_spec.js`                                                                                      |
| Generic commands                  | `RedisCmd`                   | `redis-command`    | `test/redis_command_spec.js`, `test/redis_command_matrix_spec.js`, `test/redis_command_matrix_server_spec.js` |
| Lua scripts and functions         | `RedisLua`                   | `redis-lua-script` | `test/redis_lua_spec.js`, `test/playwright/redis-editor.spec.js`                                              |
| Context injection                 | `RedisInstance`              | `redis-instance`   | `test/redis_instance_spec.js`                                                                                 |
| Shutdown and status               | `lib/connections.js`         | none               | `test/redis_status_spec.js`                                                                                   |

## Registered node types

Runtime and editor pairs:

- `redis-config`
- `redis-in`
- `redis-out`
- `redis-command`
- `redis-lua-script`
- `redis-instance`

## Connection model

Registry state in `lib/connections.js` (`createConnections`):

- `connections` — id → live ioredis client
- `usedConn` — id → reference count

Use this as the source of truth for connection sharing.

Reference counting is the rule that ties it together: `getConn(config, id)` reuses an
existing client and increments `usedConn[id]`; `disconnect(id)` decrements it and only tears
the socket down when the count reaches 0. So a shared connection survives until the **last**
referencing node closes. Getting an id key wrong silently changes who shares with whom.

### Shared vs dedicated connections

| Node               | Connection id             | Shared?             | Shutdown path                               |
| ------------------ | ------------------------- | ------------------- | ------------------------------------------- |
| `redis-in`         | `n.id`                    | dedicated per node  | forced disconnect (blocking)                |
| `redis-out`        | `n.server`                | shared by config id | graceful quit                               |
| `redis-command`    | `block ? n.id : n.server` | conditional         | `block` ? forced disconnect : graceful quit |
| `redis-lua-script` | `block ? n.id : n.server` | conditional         | graceful quit                               |
| `redis-instance`   | `n.id`                    | dedicated per node  | graceful quit                               |

Each shared key is `n.server`. This is the config node id string. It is never the display
`name` of the config node. Two past bugs came from this mistake. `redis-lua-script` once used
`n.server.name`, which is `undefined`, so all non-blocking Lua nodes shared one key. Then the
shared paths used the display name. The default name is `"Local"`, so two different servers
with that name shared one client. The `ROUTE_ROWS` table in `test/redis_command_spec.js` ("routes to its own config's DB") covers
command, out and Lua nodes with two config nodes that share the name "Local". `test/redis_lua_spec.js` and `test/redis_sentinel_deployment_spec.js` count
named `CLIENT LIST` entries to prove the `block ? n.id : n.server` split.

Confirm intent with the owner before you change an id key. It controls subscriber mode,
blocking behavior, status, and shutdown.

## Status model

`attachStatusListeners` in `lib/connections.js` adds a node to the status fan-out of its client.
Each client has one set of listeners for these events, for all nodes that use it:

- `ready`
- `error`
- `close`
- `reconnecting`
- `end`

On `ready`, each node gets the green "connected" status, or its own `onReady` callback runs in
its place (the Lua script and library load). A node that joins a client that is already ready
gets its status, or its `onReady`, at once. The cleanup function removes the node; the last node
removes the listeners. The registry's own `error` listener stays until the client ends. The
client keeps the default listener limit, so a real listener leak shows a warning.

## Shutdown model

There are two shutdown paths:

### Graceful path

Used for non-blocking connections.
`gracefulQuit`:

- skips `quit()` if the client is not ready
- otherwise attempts `client.quit()`
- falls back to `client.disconnect()` after a timeout or error

### Forced path

Used for blocking `redis-in` shutdown and for `redis-command` with `block` set.
This intentionally skips `quit()` and disconnects immediately because blocking commands can keep `QUIT` queued behind an in-flight command.

## Node behavior summary

### `redis-config`

Stores Redis connection options and cluster mode.
Options can come from typedInput values and are evaluated in runtime code.

In JSON mode, passwords are kept in a `text`-type `secrets` credential (encrypted, never in
`flows.json`) and merged into `options` at runtime; legacy password-in-options still works.
`extractSecrets` lives only in the editor (`oneditsave`). `mergeSecrets` has two copies that must stay in sync:
`lib/args.js` (runtime) and `resources/redis-editor.js` (editor).

### `redis-in`

Implements:

- blocking list pops
- sorted-set blocking pops
- `subscribe`
- `psubscribe`
- `xreadgroup`

It sends Node-RED messages from Redis events or blocking loops.

The blocking loops (blpop/brpop/bzpop/xreadgroup) retry every error with capped backoff and
end only on node close; the close handler cancels any pending backoff. The very first
`subscribe`/`psubscribe` waits for the client's `ready` event (immediately if already ready)
so it behaves the same whether or not the config sets `enableOfflineQueue: false`; a
`lazyConnect` client is started explicitly before that wait. Every reconnect after that is
handled by ioredis's own re-subscription.

### `redis-out`

Implements focused write operations with custom payload shaping for selected commands such as:

- list pushes
- stream add
- sorted-set add

The write is awaited and any failure is routed to `done(err)` so Catch nodes fire; no write is fire-and-forget.

### `redis-command`

Implements generic command execution via `client.call(...)`.
Use this for wide command coverage and advanced Redis or module commands.

### `redis-lua-script`

Executes Lua via:

- `EVAL` for unstored scripts
- `SCRIPT LOAD` + `EVALSHA` for stored scripts
- `NOSCRIPT` fallback back to `EVAL`

This node has editor-library integration and dedicated UI regression tests.

### `redis-instance`

Stores the Redis client in flow or global context so Function nodes can reuse it.
The runtime indexes `this.context()[node.location]`, so `location` must be `flow` or
`global` — the editor only offers those two. There is no `this.context().node` accessor,
so a `node` value would throw (the store is wrapped in try/catch and would be silently lost).

## Editor/runtime coupling

Do not treat `redis.html` as documentation-only.
It contains behavior:

- field defaults
- validation
- command lists
- typedInput wiring
- library metadata for Lua
- help content that must match runtime semantics

Any user-facing runtime change may require a matching editor and help change.

## Architecture invariants

Keep these true:

- runtime and editor property names match
- shutdown always removes listeners and clears status
- tests describe the intended public behavior
- Redis connections are explicitly released
- blocking and subscriber code paths remain isolated where needed
- examples stay representative of supported patterns

## Extension hotspots

Safer extension points:

- add targeted command handling in existing node branches
- add tests before changing payload normalization
- expand help text and examples
- improve validation without renaming fields

High-risk extension points:

- changing connection-id keys
- changing close semantics
- changing stream payload shapes
- changing Lua library metadata
- changing context-storage semantics
