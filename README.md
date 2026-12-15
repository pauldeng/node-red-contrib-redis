# @pauldeng/node-red-contrib-redis

[![npm version](https://img.shields.io/npm/v/@pauldeng/node-red-contrib-redis.svg)](https://www.npmjs.com/package/@pauldeng/node-red-contrib-redis)
[![Node-RED](https://img.shields.io/badge/Node--RED-5.x-red)](https://nodered.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

This package gives Redis nodes for Node-RED. The nodes use ioredis and support standalone connections,
Redis Cluster, Sentinel, and AWS MemoryDB or ElastiCache cluster endpoints. They also
support inputs that use a blocking command, pub/sub, streams, Lua scripts, and Redis client injection into
context.

Use this package for Redis event sources, queues, caches, streams, or commands. You do not need a Function node for each call.

| Cloud-style config                                                                                                                                                                           | Stream consumer groups                                                                                                                                         | Lua scripts &amp; functions                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ![Redis config editor in Cluster mode with AWS MemoryDB or ElastiCache provider, auth fields, TLS option, and successful Test connection result.](docs/assets/readme/redis-config-cloud.png) | ![Redis in editor configured for XREADGROUP with stream topic, consumer group, consumer name, and JSON parsing.](docs/assets/readme/redis-stream-consumer.png) | ![Redis Lua editor in Function mode: Mode set to Function (FCALL), a registered Function name, Keys 1, the Read-only and Block Commands options, and a Redis Functions library in the editor.](docs/assets/readme/redis-lua-fcall.png) |

## Install

In the Node-RED editor, open **Menu > Manage palette > Install**. Search for
`@pauldeng/node-red-contrib-redis`. Then install it.

To install from the command line, run these commands in your Node-RED user directory. Then
restart Node-RED.

```bash
cd ~/.node-red
npm install @pauldeng/node-red-contrib-redis
```

## Compatibility

| Package               | Supported                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------ |
| Node.js               | >= 24                                                                                      |
| Node-RED              | >= 5.0.0                                                                                   |
| Redis client          | ioredis 6.x (RESP3, legacy reply mapping)                                                  |
| Redis / Valkey server | Redis and Valkey, each tested at their current `latest` release, no pinned minimum version |
| Deployments tested    | Standalone, ACL auth, Cluster, Sentinel, Unix socket, AWS MemoryDB opt-in                  |

## Upgrade

Version 4.0.0 needs Node.js 24 or later. It also changes some behavior of `redis-in`,
`redis-instance`, and the Test connection route. Before you upgrade a production flow, read the **Breaking changes** section of
[CHANGELOG.md](CHANGELOG.md). Node.js 22 users stay on
the 3.0.x line.

## Quickstart

1. Add a **redis-config** node. Select the connection shape: **Single**, **Cluster**,
   **Sentinel**, or **ConnString** from an environment variable.
2. Before you deploy, click **Test connection**. In JSON mode, Node-RED stores the password in
   encrypted credentials. In environment-variable mode, the secrets stay in the environment.
3. Add one of the runtime nodes:
   - **redis in** for subscriptions, queues that use a blocking command, and `XREADGROUP`.
   - **redis out** for writes such as `RPUSH`, `PUBLISH`, `XADD`, and `ZADD`.
   - **redis cmd** for a wide range of Redis and module commands.
   - **redis lua** for atomic Lua scripts.
   - **redis instance** to put an ioredis client in flow or global context.
4. Import an example flow from the
   [examples folder](https://github.com/pauldeng/node-red-contrib-redis/tree/main/examples).
   Do not start from an empty canvas.

Example flows:

- [`redis-set-and-get.json`](https://github.com/pauldeng/node-red-contrib-redis/blob/main/examples/redis-set-and-get.json):
  basic set and get commands.
- [`redis-list-queue.json`](https://github.com/pauldeng/node-red-contrib-redis/blob/main/examples/redis-list-queue.json):
  list producer and a consumer that uses a blocking command.
- [`redis-priority-queue.json`](https://github.com/pauldeng/node-red-contrib-redis/blob/main/examples/redis-priority-queue.json):
  sorted-set priority queue.
- [`redis-pub-sub.json`](https://github.com/pauldeng/node-red-contrib-redis/blob/main/examples/redis-pub-sub.json)
  and
  [`redis-psubscribe.json`](https://github.com/pauldeng/node-red-contrib-redis/blob/main/examples/redis-psubscribe.json):
  channels and pattern subscriptions.
- [`redis-streams.json`](https://github.com/pauldeng/node-red-contrib-redis/blob/main/examples/redis-streams.json):
  `XADD` with an `XREADGROUP` consumer.
- [`redis-lua-script.json`](https://github.com/pauldeng/node-red-contrib-redis/blob/main/examples/redis-lua-script.json):
  Lua script patterns.
- [`redis-fcall.json`](https://github.com/pauldeng/node-red-contrib-redis/blob/main/examples/redis-fcall.json):
  Redis Functions (`FCALL`) pattern.
- [`redis-script-function-management.json`](https://github.com/pauldeng/node-red-contrib-redis/blob/main/examples/redis-script-function-management.json):
  `FUNCTION` and `SCRIPT` management (LOAD, LIST, STATS, DELETE, EXISTS, FLUSH) with
  `redis-command`.
- [`redis-instance.json`](https://github.com/pauldeng/node-red-contrib-redis/blob/main/examples/redis-instance.json):
  a client in global context that a Function node uses.

## Nodes

| Node               | Use                              | Highlights                                                                                                                                                                                                                                                                                                |
| ------------------ | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redis-config`     | Shared connection configuration  | Single Redis (TCP or Unix socket), Cluster, Sentinel, AWS MemoryDB/ElastiCache endpoints, JSON from the environment, encrypted credential storage, and Test connection.                                                                                                                                   |
| `redis-in`         | Redis as an input source         | `BLPOP`, `BRPOP`, `BZPOPMIN`, `BZPOPMAX`, `SUBSCRIBE`, `PSUBSCRIBE`, and `XREADGROUP`. For `XREADGROUP`, Topic is `<stream-key>:<id>`, split at the _last_ colon, so the stream key can contain colons. A consumer that uses a blocking command tries again with a limited backoff until the node closes. |
| `redis-out`        | Focused writes                   | List pushes, publish, `XADD`, and `ZADD`. The node waits for each write and sends a failure to the Node-RED error path.                                                                                                                                                                                   |
| `redis-command`    | General Redis commands           | Runs the configured command through ioredis. Accepts JSON params and message overrides. Has a dedicated-connection option for blocking commands. Runs the `FUNCTION` and `SCRIPT` management subcommands.                                                                                                 |
| `redis-lua-script` | Atomic server-side logic         | Script mode (`EVAL`/`EVAL_RO`, stored `SCRIPT LOAD` + `EVALSHA`/`EVALSHA_RO`, `NOSCRIPT` recovery) and Function mode (`FUNCTION LOAD REPLACE` + `FCALL`/`FCALL_RO`). Has a Lua editor, library metadata, and a dedicated-connection option.                                                               |
| `redis-instance`   | Advanced Function-node workflows | Stores a live ioredis client in flow or global context under a configured key.                                                                                                                                                                                                                            |

## Configuration Notes

### Standalone

Use the Connection tab for the usual case. You can also use JSON:

```json
{
  "host": "127.0.0.1",
  "port": 6379,
  "db": 0
}
```

If your Redis server needs ACL auth or TLS, add `username`, `password`, and `tls: {}`. In JSON
mode, Node-RED moves a saved password into its credentials. The password does not stay in the
exported flow.

### Redis Cluster

Cluster mode accepts an array of startup nodes. The node also applies the username and
password of the startup nodes to the ioredis `redisOptions`. Because of this, the cluster nodes
that ioredis discovers also authenticate.

```json
[
  {
    "host": "127.0.0.1",
    "port": 7000,
    "username": "node_red",
    "password": "use-an-environment-secret"
  }
]
```

For an AWS MemoryDB or ElastiCache cluster configuration endpoint, use the provider in the
Connection tab. You can also add `dnsLookupStrategy: "identity"` in JSON. This setting sets identity
DNS lookup and TLS to on for the cluster connection.

```json
[
  {
    "host": "clustercfg.example.memorydb.region.amazonaws.com",
    "port": 6379,
    "username": "node_red",
    "password": "use-an-environment-secret",
    "dnsLookupStrategy": "identity"
  }
]
```

### Sentinel

Sentinel mode uses a master name and the Sentinel endpoints:

```json
{
  "name": "mymaster",
  "sentinels": [
    {
      "host": "127.0.0.1",
      "port": 26379
    }
  ],
  "username": "node_red",
  "password": "use-an-environment-secret"
}
```

If the Sentinel nodes need auth or TLS, use `sentinelUsername`, `sentinelPassword`, and
`sentinelTLS`.

The **Role** select sets the server: **Master** (default), **Replica** (`"role": "slave"`), or
**Replica with master fallback** (`"role": "slave-master"`). By default, a replica rejects writes. Use a
replica role only for read-only flows, with a second config node for writers.

### Environment Variables

Select **ConnString > Environment variable**. Then enter the variable name. The value can be one
of these types:

- an ioredis connection string
- a standalone JSON object
- an array of cluster startup nodes
- a Sentinel JSON object

```bash
export NODE_RED_REDIS_OPTIONS='{"host":"127.0.0.1","port":6379}'
```

Environment-variable mode is good for deployments. The secrets stay out of `flows.json` and out
of exported flow snippets.

For passwords, use JSON object options or encrypted credentials. Do not put a password in a
Redis connection URL. A password in object form is easier to inspect and to move. The Test
connection result does not show a password.

## Message Patterns

`redis-in` sends Redis data as Node-RED messages. A pub/sub message has `msg.topic` and
`msg.payload`. A pattern subscription also has `msg.pattern`. A stream consumer group message has
`msg.stream`, `msg.messageId`, and `msg.payload`.

In `redis-out` and `redis-command`, an input message can override the configured keys and
arguments. For flows that write much data, add a Catch node. A Redis command failure goes
through the normal Node-RED error path. The node does not discard it.

Before you write a Function node for an advanced command or a Redis module, use
`redis-command`. `redis-lua-script` _runs_ Lua scripts and Redis Functions. The `FUNCTION *` and `SCRIPT *`
_management_ subcommands run through `redis-command`. If your code needs ioredis directly, use
`redis-instance`.

## Development and Tests

To install the dependencies, run:

```bash
npm install
```

To run the browser editor tests, run:

```bash
npm run test:playwright
```

To run the full test suite, run this command. It starts each deployment in Docker:

```bash
npm test
```

The tests cover standalone Redis with and without auth, Redis Cluster, and Redis Sentinel. They
also cover AWS MemoryDB if `MEMORYDB_ENABLED=1` and the endpoint credentials are in the
environment. For the Docker boundary, see [`docs/TESTING.md`](docs/TESTING.md). For the
implementation, see [`docs/NODE_GUIDE.md`](docs/NODE_GUIDE.md) and
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## License

[MIT](LICENSE)
