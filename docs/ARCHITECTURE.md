# Architecture

This package is a Node-RED node module. It has one runtime entry file, helper files in `lib/`, one editor and help file, and one editor script.

## Code map

| File                        | Owns                                                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `redis.js`                  | The Node-RED entry point. The node constructors: `RedisConfig`, `RedisIn`, `RedisOut`, `RedisCmd`, `RedisLua`, `RedisInstance`.                              |
| `lib/connections.js`        | The connection registry (`createConnections`: `getConn`, `disconnect`, status fan-out), `gracefulQuit`, the client builders, `withMaintNotificationsCompat`. |
| `lib/diagnostics.js`        | The `POST /redis-config/test` route (`registerDiagnostics`, `testRedisConnection`).                                                                          |
| `lib/args.js`               | The pure helpers: `evaluateConnectionOptions`, `mergeSecrets`, `parseSecrets`, `dispatchCommandName`, `xaddFields`, `toPairs`.                               |
| `redis.html`                | The editor node definitions (`defaults`, typedInput setup), the form templates and the help text.                                                            |
| `resources/redis-editor.js` | The shared editor helpers: command list, secrets merge and extract, endpoint and option helpers, Lua templates and library fields.                           |
| `package.json`              | The Node-RED registration, the scripts and the `files` allowlist.                                                                                            |
| `examples/`                 | The example flows.                                                                                                                                           |

Find a symbol with `grep -n "function RedisLua" redis.js`. Do not use line numbers.

Where to read for each feature:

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

Each node type has a runtime constructor and an editor definition:

- `redis-config`
- `redis-in`
- `redis-out`
- `redis-command`
- `redis-lua-script`
- `redis-instance`

## Connection model

`lib/connections.js` (`createConnections`) keeps two registries:

- `connections` maps an id to a live ioredis client.
- `usedConn` maps an id to a reference count.

These registries are the source of truth for shared connections.

`getConn(config, id)` reuses a current client and increments `usedConn[id]`. `disconnect(id)` decrements the count. It closes the socket only when the count reaches 0. A shared connection stays open until the **last** node that uses it closes. If an id key is wrong, nodes share a client with the wrong nodes, and no error occurs.

### Shared and dedicated connections

| Node               | Connection id             | Shared?                 | Shutdown path                               |
| ------------------ | ------------------------- | ----------------------- | ------------------------------------------- |
| `redis-in`         | `n.id`                    | dedicated for each node | forced disconnect (blocking)                |
| `redis-out`        | `n.server`                | shared by config id     | graceful quit                               |
| `redis-command`    | `block ? n.id : n.server` | conditional             | `block` ? forced disconnect : graceful quit |
| `redis-lua-script` | `block ? n.id : n.server` | conditional             | graceful quit                               |
| `redis-instance`   | `n.id`                    | dedicated for each node | graceful quit                               |

The shared key is `n.server`. This is the id string of the config node. It is not the display `name` of the config node. Two past bugs resulted from this error:

- `redis-lua-script` used `n.server.name`, which is `undefined`. All non-blocking Lua nodes shared one key.
- The shared paths used the display name. The default name is `"Local"`, so two different servers with that name shared one client.

The `ROUTE_ROWS` table in `test/redis_command_spec.js` ("routes to its own config's DB") covers the command, out and Lua nodes. It uses two config nodes that have the name "Local". `test/redis_lua_spec.js` and `test/redis_sentinel_deployment_spec.js` count the named `CLIENT LIST` entries. These counts prove the `block ? n.id : n.server` split.

Before you change an id key, get approval from the owner. An id key controls subscriber mode, blocking behavior, status and shutdown.

## Status model

`attachStatusListeners` in `lib/connections.js` adds a node to the status fan-out of its client. Each client has one set of listeners for these events. All nodes that use the client share the set.

- `ready`
- `error`
- `close`
- `reconnecting`
- `end`

On `ready`, each node gets the green "connected" status. A node can have its own `onReady` callback in place of the status. The Lua script and library load use this callback.

A node that joins a client in the ready state gets its status, or runs its `onReady`, at once.

The cleanup function removes the node. The last node removes the listeners. The `error` listener of the registry stays until the client ends. The client keeps the default listener limit, so a real listener leak causes a warning.

## Shutdown model

There are two shutdown paths.

### Graceful path

Non-blocking connections use this path. `gracefulQuit` does these steps:

- If the client is not ready, it calls `client.disconnect()` if the client did not end. It does not call `quit()`.
- If the client is ready, it calls `client.quit()`.
- If `quit()` fails, it calls `client.disconnect()`.
- If `quit()` does not finish before the deadline, it disconnects the client and destroys the socket.

### Forced path

Blocking `redis-in` shutdown and `redis-command` with `block` set use this path. The path does not call `quit()`. It disconnects at once. A blocking command can keep `QUIT` in the queue behind a command that is in progress.

## Node behavior summary

### `redis-config`

`redis-config` stores the Redis connection options and the cluster mode. typedInput values can supply the options. The runtime code evaluates them.

In JSON mode, the editor stores the passwords in a `text`-type `secrets` credential. The credential is encrypted and is not in `flows.json`. The runtime merges it into `options`. A legacy password in the options continues to work. `extractSecrets` is only in the editor (`oneditsave`). `mergeSecrets` has two copies, which must stay the same: `lib/args.js` (runtime) and `resources/redis-editor.js` (editor).

### `redis-in`

`redis-in` implements these functions:

- blocking list pops
- blocking sorted-set pops
- `subscribe`
- `psubscribe`
- `xreadgroup`

It sends Node-RED messages from Redis events or from the blocking loops.

The blocking loops (blpop, brpop, bzpop, xreadgroup) retry every error with a capped backoff. They end only when the node closes. The close handler cancels any active backoff.

The first `subscribe` or `psubscribe` waits for the `ready` event of the client. If the client is ready, it does not wait. This gives the same behavior when the config sets `enableOfflineQueue: false`. The node starts a `lazyConnect` client explicitly before the wait. ioredis re-subscribes after each later reconnect.

### `redis-out`

`redis-out` implements focused write operations. For some commands, it changes the payload shape:

- list pushes
- stream add
- sorted-set add

The node waits for the write and sends each failure to `done(err)`, so Catch nodes run. No write is fire-and-forget.

### `redis-command`

`redis-command` runs a generic command with `client.call(...)`. Use it for a wide range of commands and for advanced Redis or module commands.

### `redis-lua-script`

`redis-lua-script` runs Lua with these commands:

- `EVAL` for scripts that are not stored
- `SCRIPT LOAD` and `EVALSHA` for stored scripts
- `EVAL` as the fallback when `NOSCRIPT` occurs

This node has an integration with the editor library. It has dedicated regression tests for the UI.

### `redis-instance`

`redis-instance` stores the Redis client in the flow context or the global context. Function nodes can then reuse the client. The runtime uses `this.context()[node.location]`, so `location` must be `flow` or `global`. The editor offers only these two values. `this.context()` has no `node` accessor, so a `node` value throws an error. The runtime catches the error and logs a warning with `node.warn`.

The runtime does not store the client in a `localfilesystem` context store. See the context store rule in NODE_GUIDE.md.

## Editor and runtime coupling

`redis.html` contains behavior. Do not treat it as documentation only. It contains:

- the field defaults
- the validation
- the command lists
- the typedInput setup
- the library metadata for Lua
- the help content, which must match the runtime behavior

A change to the runtime that the user can see can need a change to the editor and the help text.

## Architecture invariants

Keep these statements true:

- The property names in the runtime and the editor are the same.
- Shutdown always removes the listeners and clears the status.
- The tests describe the expected public behavior.
- The code explicitly releases each Redis connection.
- Blocking and subscriber code paths stay isolated where necessary.
- The examples stay representative of the supported patterns.

## Extension hotspots

Safer extension points:

- Add code that handles targeted commands in the current node branches.
- Before you change payload normalization, add tests.
- Expand the help text and the examples.
- Improve the validation without a rename of fields.

High-risk extension points:

- a change to the connection-id keys
- a change to the close semantics
- a change to the stream payload shapes
- a change to the Lua library metadata
- a change to the context-storage semantics
