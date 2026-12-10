# Architecture

This package is a classic Node-RED node module with one runtime file and one editor/help file.

## Files and responsibilities

`../redis.js`

- exports the Node-RED module
- registers all runtime node types
- owns connection pooling and shutdown logic

`../redis.html`

- registers all editor node definitions
- defines forms, defaults, labels, help text, and command lists

`../package.json`

- registers the package with Node-RED
- defines scripts and dependencies

## Registered node types

Runtime and editor pairs:

- `redis-config`
- `redis-in`
- `redis-out`
- `redis-command`
- `redis-lua-script`
- `redis-instance`

## Connection model

Module-level state in `redis.js`:

- `connections` — id → live ioredis client
- `usedConn` — id → reference count

Use this as the source of truth for connection sharing.

Reference counting is the rule that ties it together: `getConn(config, id)` reuses an
existing client and increments `usedConn[id]`; `disconnect(id)` decrements it and only tears
the socket down when the count reaches 0. So a shared connection survives until the **last**
referencing node closes. Getting an id key wrong silently changes who shares with whom.

A per-node-type cheat-sheet of which id each node uses lives in `REFERENCE_MAP.md`
(Connection-id quick reference). Keep the two in sync.

### Shared vs dedicated connections

`redis-in`

- uses `getConn(this.server, n.id)`
- each node instance gets its own connection id
- this matches subscriber and blocking-input needs

`redis-out`

- uses `getConn(this.server, n.server)`
- write nodes share by config-node id

`redis-command`

- uses `n.id` when `block` is true
- otherwise shares by config-node id (`n.server`)

`redis-lua-script`

- uses a block-sensitive connection id path
- non-blocking mode shares by config-node id (`n.server`)
- treat this area as high-risk and verify intent before changing it

`redis-instance`

- uses a per-node id and stores the client into Node-RED context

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

Used for blocking `redis-in` shutdown.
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
