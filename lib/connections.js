"use strict";

// Connection registry. redis.js calls createConnections() once for each load of the module, so
// the registry has the same lifetime as before: one for each Node-RED runtime start.
// Shared connections are keyed by the config node id, dedicated ones by the node id.
const Redis = require("ioredis");
const { EventEmitter, once } = require("node:events");

const GRACEFUL_QUIT_TIMEOUT_MS = 2000;

function buildClusterClient(clusterOptions, clientOptions) {
  if (Array.isArray(clusterOptions)) {
    var identityNode = clusterOptions.find(function (nodeOptions) {
      return nodeOptions && nodeOptions.dnsLookupStrategy === "identity";
    });
    var authNode = clusterOptions.find(function (nodeOptions) {
      return (
        nodeOptions &&
        (nodeOptions.username ||
          nodeOptions.password ||
          Object.prototype.hasOwnProperty.call(nodeOptions, "tls"))
      );
    });
    var startupNodes = clusterOptions.map(function (nodeOptions) {
      var startupNode = Object.assign({}, nodeOptions);
      delete startupNode.dnsLookupStrategy;
      return startupNode;
    });

    var clusterClientOptions = Object.assign({}, clientOptions || {});
    if (authNode) {
      clusterClientOptions.redisOptions = Object.assign(
        {},
        clusterClientOptions.redisOptions || {}
      );
      if (authNode.username) {
        clusterClientOptions.redisOptions.username = authNode.username;
      }
      if (authNode.password) {
        clusterClientOptions.redisOptions.password = authNode.password;
      }
      if (Object.prototype.hasOwnProperty.call(authNode, "tls")) {
        clusterClientOptions.redisOptions.tls = authNode.tls === true ? {} : authNode.tls;
      }
    }

    if (identityNode) {
      clusterClientOptions.dnsLookup = function (address, callback) {
        callback(null, address);
      };
      clusterClientOptions.redisOptions = clusterClientOptions.redisOptions || {};
      if (!Object.prototype.hasOwnProperty.call(clusterClientOptions.redisOptions, "tls")) {
        clusterClientOptions.redisOptions.tls = {};
      }
    }

    return new Redis.Cluster(startupNodes, clusterClientOptions);
  }
  if (clientOptions) {
    return new Redis.Cluster(clusterOptions, clientOptions);
  }
  return new Redis.Cluster(clusterOptions);
}

function isClusterConnection(options, cluster) {
  return cluster === true || cluster === "true" || Array.isArray(options);
}

function buildRedisClient(options, cluster) {
  if (isClusterConnection(options, cluster)) {
    return buildClusterClient(options);
  }
  return new Redis(withMaintNotificationsCompat(options));
}

// ioredis 6.1 pauses writes during a maintenance handoff (MOVING). With the user option
// enableOfflineQueue:false that rejects a write on a ready client, which 3.x did not do.
// Keep the 3.x behavior unless the user chose a maintNotifications value.
function withMaintNotificationsCompat(options) {
  if (
    options &&
    typeof options === "object" &&
    options.enableOfflineQueue === false &&
    !("maintNotifications" in options)
  ) {
    return Object.assign({}, options, { maintNotifications: "disabled" });
  }
  return options;
}

// Sends QUIT so in-flight replies drain before the socket closes.
// Skipped when the connection is not ready (bad host, reconnecting) to avoid
// queuing a command that can never be sent.
// Returns within GRACEFUL_QUIT_TIMEOUT_MS even if QUIT stalls on a half-open peer: ioredis
// only settles a stalled QUIT when the socket closes, which can take the user's
// disconnectTimeout, so the deadline forces the disconnect and does not wait for that.
async function gracefulQuit(client) {
  if (client.status !== "ready") {
    if (client.status !== "end") {
      try {
        client.disconnect();
      } catch (e) {}
    }
    return;
  }
  let timedOut = false;
  const quitEvents = new EventEmitter();
  const quit = async function () {
    try {
      await client.quit();
    } catch (e) {
      // After the deadline the forced close below already ended the client. A second
      // disconnect() would start a disconnectTimeout timer on a closed socket that nothing
      // clears.
      if (!timedOut && client.status !== "end") {
        try {
          client.disconnect();
        } catch (_) {}
      }
    }
    quitEvents.emit("done");
  };
  // Not awaited: quit() reaches its first await before it can emit "done".
  quit();
  try {
    await once(quitEvents, "done", { signal: AbortSignal.timeout(GRACEFUL_QUIT_TIMEOUT_MS) });
  } catch (e) {
    if (e.name !== "AbortError") {
      throw e;
    }
    // disconnect() ends the socket politely and keeps a timer for up to disconnectTimeout.
    // QUIT already stalled, so the peer will not answer: destroy the socket now so that no
    // timer delays the Node-RED shutdown. Take the socket first; disconnect() releases it.
    timedOut = true;
    const streams =
      typeof client.nodes === "function" ? client.nodes().map((n) => n.stream) : [client.stream];
    try {
      if (client.status !== "end") {
        client.disconnect();
      }
    } catch (_) {}
    for (const stream of streams) {
      if (stream) {
        stream.destroy();
      }
    }
  }
}

function createConnections() {
  let connections = {};
  let usedConn = {};

  // Attaches ioredis connection-event listeners to drive node.status.
  // Returns a cleanup function that removes all attached listeners.
  // onReady is optional; defaults to showing green "connected".
  function attachStatusListeners(node, client, onReady) {
    // Shared config connections can legitimately have many node status listeners.
    client.setMaxListeners(0);
    var _onReady =
      onReady ||
      function () {
        node.status({ fill: "green", shape: "dot", text: "connected" });
      };
    var onError = function (e) {
      node.status({ fill: "red", shape: "ring", text: e.message });
    };
    var onClose = function () {
      node.status({ fill: "yellow", shape: "ring", text: "disconnected" });
    };
    var onReconnecting = function () {
      node.status({ fill: "yellow", shape: "ring", text: "reconnecting" });
    };
    var onEnd = function () {
      node.status({ fill: "red", shape: "ring", text: "disconnected" });
    };

    client.on("ready", _onReady);
    client.on("error", onError);
    client.on("close", onClose);
    client.on("reconnecting", onReconnecting);
    client.on("end", onEnd);

    // Set status immediately based on the client's current state (handles shared connections).
    var s = client.status;
    if (s === "ready") {
      _onReady();
    } else if (s === "end") {
      onEnd();
    } else if (s === "reconnecting") {
      onReconnecting();
    } else {
      node.status({ fill: "yellow", shape: "ring", text: "connecting" });
    }

    return function () {
      client.removeListener("ready", _onReady);
      client.removeListener("error", onError);
      client.removeListener("close", onClose);
      client.removeListener("reconnecting", onReconnecting);
      client.removeListener("end", onEnd);
    };
  }

  // Always throws or returns a usable, connected client — never `undefined` — so no
  // caller ever attaches listeners or handlers to a missing client.
  function getConn(config, id) {
    if (connections[id]) {
      usedConn[id]++;
      return connections[id];
    }

    if (!config) {
      throw new Error(
        'Missing redis-config: no configuration node found for id "' +
          id +
          "\". Check that this node's Server field points to an existing Redis configuration node."
      );
    }

    let options = config.options;

    if (!options) {
      let message =
        'redis-config "' +
        (config.name || config.id) +
        '" has no usable connection options - missing or invalid Options ' +
        "(are you upgrading from an old version?).";
      config.error(message, null);
      throw new Error(message);
    }
    try {
      connections[id] = buildRedisClient(options, config.cluster);

      connections[id].on("error", (e) => {
        config.error(e, null);
      });

      if (usedConn[id] === undefined) {
        usedConn[id] = 1;
      }
      return connections[id];
    } catch (e) {
      config.error(e.message, null);
      throw e;
    }
  }

  // force=true skips QUIT and disconnects the socket immediately.
  // Use for blocking connections (BLPOP/XREADGROUP BLOCK 0): QUIT would be
  // queued behind the in-flight command and never sent, so the timeout would
  // fire anyway — an immediate disconnect is both faster and correct because
  // running=false is already set before this is called.
  async function disconnect(id, force) {
    if (usedConn[id] !== undefined) {
      usedConn[id]--;
    }
    if (connections[id] && usedConn[id] <= 0) {
      var client = connections[id];
      delete connections[id];
      delete usedConn[id];
      if (force) {
        if (client.status !== "end") {
          try {
            client.disconnect();
          } catch (e) {}
        }
        return;
      }
      await gracefulQuit(client);
    }
  }

  return { attachStatusListeners, disconnect, getConn };
}

module.exports = {
  buildClusterClient,
  buildRedisClient,
  createConnections,
  gracefulQuit,
  isClusterConnection,
  withMaintNotificationsCompat,
};
