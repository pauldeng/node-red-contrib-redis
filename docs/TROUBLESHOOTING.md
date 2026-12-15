# Troubleshooting

When tests fail or when Redis behavior is not consistent, use this guide. When a node fails only at runtime, also use this guide.

## Docker Or Redis Deployment Is Not Running

`npm test` starts the Redis deployments through Docker Compose. A connection failure usually has one of these causes:

- Docker is not available.
- A test port is in use.
- The deployment was not ready before the timeout.

Symptoms:

- connection refused
- Docker permission errors
- port allocation errors on `6379`, `7000`, `7001` or the Sentinel ports
- status tests stay red
- most specs fail quickly

Before you debug node code, run `docker info` or `sudo -n docker info`. Make sure that no separate Redis process uses the runner ports.

## Redis Version Mismatch

The test suite covers modern Redis commands. These include streams, newer sorted-set and list commands, Lua scripts and newer hash commands.

Symptoms:

- `ERR unknown command`
- command-family specs fail, but basic `SET` and `GET` continue to work
- failures are in one command-family spec

First, confirm that the deployment under test uses the expected image. The primary matrix pulls the pinned Redis or Valkey image tags once for each test run. It verifies the engine that `INFO server` reports and logs the resolved version. The Redis 8.10-specific tests depend on a capability check. They run when the selected image has the feature. They skip when it does not.

## Stale Test Keys

The tests use real Redis keys. Each spec deletes its namespaced keys in `after()`. An interrupted run can leave keys.

Symptoms:

- an expected empty list, set or hash is not empty
- a consumer group exists from a previous run
- a command returns old data

Delete only the keys of the affected namespace. To keep other keys, do not run a database-wide cleanup. That cleanup deletes all keys in the local test Redis.

## Stream Consumer Groups

`redis-in` with `xreadgroup` needs a consumer group that exists before the node starts.

Symptoms:

- a `NOGROUP` warning
- the node sends no stream messages

Before you start the node, create the group. Example:

```bash
XGROUP CREATE mystream workers $ MKSTREAM
```

The `redis-in` topic format for streams is:

```text
<stream-key>:<start-id>
```

The _last_ colon separates the stream key from the start ID. The stream key can contain colons.

Example:

```text
taskstream:>
app:events:log:>
```

## Pub/Sub Timing

A pub/sub test or flow can miss messages if the publisher sends before the subscriber is fully subscribed.

Symptoms:

- pub/sub tests that sometimes reach the timeout
- the publish command succeeds but the subscriber receives no message

Wait until the subscriber node shows the `subscribed` status. Then publish. The tests wait for that status event. Do not use a fixed delay.

## Blocking Commands

A blocking command can occupy a Redis connection.

Examples:

- `BLPOP`
- `BRPOP`
- `BZPOPMIN`
- `BZPOPMAX`
- `XREADGROUP BLOCK 0`

Where dedicated or blocking connection settings are available, use them. When you change the shutdown behavior, check that blocking nodes disconnect by force. A blocking `redis-in` disconnects by force on purpose. It does not send `QUIT`.

## Lua Library UI

`test/playwright/redis-editor.spec.js` guards the Lua editor and library behavior.

Symptoms:

- the Open Library or Save Library button does not work
- the values of the stored or block checkbox are lost
- the editor saves Lua files with the wrong extension

Check that `RED.library.create(...)` uses:

- `type: "lua"`
- `ext: "lua"`
- explicit `get` and `set` handlers for `stored`
- explicit `get` and `set` handlers for `block`

## Test Harness Lifecycle

Each spec file starts one real Node-RED child (`test/helpers/node-red.js`).

The common pattern is:

1. `startNodeRed()` in `before()`
2. `nr.deploy(flows)`
3. `nr.inject(id)`, then `nr.waitFor("debug" | "status" | "error", predicate)`
4. `nr.stop()` in `after()`

If a wait reaches the timeout, the error shows the last log lines of Node-RED. `stop()` throws an error if the child needed SIGKILL or exited early.

## Agent Sandbox Issues

Some environments can block file edits, service commands, Redis restarts or package installation.

If a command fails with a sandbox or permission error, do not run a broad destructive command. Ask for explicit permission, or use the narrowest approved command that the task needs.

## Test Connection Output

The Test connection route of `redis-config` and its log line contain only a fixed message and an error code. No secret reaches the editor, the log or the Debug sidebar. Two outputs are not in this scope:

- the raw process stderr of ioredis (for example its ready-check `console.warn`, which quotes the server error)
- the `DEBUG=ioredis:*` output

The operator enables the second output, and it applies to every client. Keep both off in shared environments.

## Node status text

| Status text                                  | Cause                                                                                   | Fix                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `invalid topic`                              | `redis-in` `xreadgroup`: the stream key or the ID in the Topic is missing               | Write both parts, for example `mystream:>`.                                                                |
| `invalid timeout`                            | `redis-in` with a blocking pop: Timeout is negative or not a finite number              | Use `0` or a positive number.                                                                              |
| `invalid batch size`                         | `redis-in` in batch mode: Batch size is not a whole number from 2 to 1000               | Use a whole number from 2 to 1000.                                                                         |
| `retrying`                                   | A blocking read or the follow-up pop of a batch failed. The node waits and tries again. | Read the warning in the Debug sidebar. Check the server and the ACL permissions.                           |
| `subscribe failed`                           | The `SUBSCRIBE` or `PSUBSCRIBE` call failed                                             | Read the error. It can point to the ACL permissions or the connection.                                     |
| `connect failed`                             | The first connection of a `redis-in` subscription failed for good                       | Check the host, port, login, and TLS of the config node. Use **Test connection**.                          |
| `context store refused`                      | `redis-instance` resolved to a `localfilesystem` store                                  | Name a memory store in the Topic. Or remove the store prefix and add a `memory` store to `contextStorage`. |
| `script not loaded`, `library not loaded`    | `SCRIPT LOAD` or `FUNCTION LOAD` failed                                                 | Read the error in the Debug sidebar.                                                                       |
| `no library source`, `missing function name` | `redis-lua-script` in Function mode has no library source or no **Function** name       | Add the library source or the **Function** name.                                                           |

## Where To Look Next

- **Runtime and editor behavior:** `docs/NODE_GUIDE.md`
- **Connection lifecycle:** `docs/ARCHITECTURE.md`
- **Test requirements:** `docs/TESTING.md`
- **Code map:** `docs/ARCHITECTURE.md`
