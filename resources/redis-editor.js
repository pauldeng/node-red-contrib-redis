"use strict";
// Shared editor code for redis.html. The browser loads this file with a <script> tag.
// Tests load it with require().
var RedisEditor = (function () {
  function extractSecrets(options) {
    var secrets = {};
    if (Array.isArray(options)) {
      var pws = options.map(function (node) {
        return node && node.password ? node.password : "";
      });
      if (
        pws.some(function (p) {
          return p;
        })
      ) {
        secrets.nodes = pws;
      }
      var strippedNodes = options.map(function (node) {
        var copy = Object.assign({}, node);
        delete copy.password;
        return copy;
      });
      return { stripped: strippedNodes, secrets: secrets };
    }
    if (options && typeof options === "object") {
      var stripped = Object.assign({}, options);
      if (Array.isArray(options.sentinels)) {
        if (options.password) {
          secrets.password = options.password;
        }
        if (options.sentinelPassword) {
          secrets.sentinelPassword = options.sentinelPassword;
        }
        delete stripped.password;
        delete stripped.sentinelPassword;
      } else {
        if (options.password) {
          secrets.password = options.password;
        }
        delete stripped.password;
      }
      return { stripped: stripped, secrets: secrets };
    }
    return { stripped: options, secrets: secrets };
  }
  function mergeSecrets(options, secrets) {
    if (!secrets || typeof secrets !== "object") {
      return options;
    }
    if (Array.isArray(options)) {
      if (Array.isArray(secrets.nodes)) {
        secrets.nodes.forEach(function (pw, i) {
          if (pw && options[i]) {
            options[i].password = pw;
          }
        });
      }
      return options;
    }
    if (options && typeof options === "object") {
      if (Array.isArray(options.sentinels)) {
        if (secrets.password) {
          options.password = secrets.password;
        }
        if (secrets.sentinelPassword) {
          options.sentinelPassword = secrets.sentinelPassword;
        }
      } else if (secrets.password) {
        options.password = secrets.password;
      }
    }
    return options;
  }
  function parseSecrets(value) {
    if (!value) {
      return {};
    }
    try {
      return JSON.parse(value) || {};
    } catch (e) {
      return {};
    }
  }

  function asNumber(value, fallback) {
    if (value === undefined || value === null || value === "") {
      return fallback;
    }
    var parsed = Number(value);
    return Number.isNaN(parsed) ? fallback : parsed;
  }

  function parseEndpoint(value, defaultPort) {
    var endpoint = (value || "").trim();
    if (!endpoint) {
      return {
        host: "",
        port: defaultPort,
      };
    }
    var port = defaultPort;
    var host = endpoint;
    var bracketMatch = endpoint.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (bracketMatch) {
      host = bracketMatch[1];
      if (bracketMatch[2]) {
        port = asNumber(bracketMatch[2], defaultPort);
      }
    } else {
      var portMatch = endpoint.match(/^(.*):(\d+)$/);
      if (portMatch && portMatch[1].indexOf(":") === -1) {
        host = portMatch[1];
        port = asNumber(portMatch[2], defaultPort);
      }
    }
    return {
      host: host,
      port: port,
    };
  }

  function formatEndpoint(host, port) {
    if (!host) {
      return "";
    }
    if (host.indexOf(":") !== -1 && host[0] !== "[") {
      return "[" + host + "]:" + port;
    }
    return host + ":" + port;
  }

  function cleanKnownSingleKeys(options) {
    var copy = {};
    if (Array.isArray(options)) {
      return copy;
    }
    Object.keys(options || {}).forEach(function (key) {
      if (
        ["host", "port", "family", "username", "password", "db", "tls", "path"].indexOf(key) === -1
      ) {
        copy[key] = options[key];
      }
    });
    return copy;
  }

  function cleanKnownClusterNodeKeys(options) {
    var copy = {};
    Object.keys(options || {}).forEach(function (key) {
      if (["host", "port", "username", "password", "db", "tls"].indexOf(key) === -1) {
        copy[key] = options[key];
      }
    });
    return copy;
  }

  function cleanKnownSentinelKeys(options) {
    var copy = {};
    if (Array.isArray(options)) {
      return copy;
    }
    Object.keys(options || {}).forEach(function (key) {
      if (
        [
          "sentinels",
          "name",
          "role",
          "host",
          "port",
          "path",
          "username",
          "password",
          "tls",
          "sentinelUsername",
          "sentinelPassword",
          "sentinelTLS",
        ].indexOf(key) === -1
      ) {
        copy[key] = options[key];
      }
    });
    return copy;
  }

  // Suggestions for the redis-command Command field. Test: redis_command_datalist_spec.js.
  var COMMANDS = [
    "ACL",
    "APPEND",
    "AUTH",
    "BGREWRITEAOF",
    "BGSAVE",
    "BITCOUNT",
    "BITFIELD",
    "BITFIELD_RO",
    "BITOP",
    "BITPOS",
    "BITRANGEINTARRAY",
    "BLMOVE",
    "BLMOVEM",
    "BLMPOP",
    "BLPOP",
    "BRPOP",
    "BRPOPLPUSH",
    "BZMOVE",
    "BZMPOP",
    "BZPOPMAX",
    "BZPOPMIN",
    "CLIENT",
    "CLUSTER",
    "COMMAND",
    "CONFIG",
    "COPY",
    "DBSIZE",
    "DECR",
    "DECRBY",
    "DEL",
    "DELEX",
    "DISCARD",
    "DUMP",
    "ECHO",
    "EVAL",
    "EVALSHA",
    "EVALSHA_RO",
    "EVAL_RO",
    "EXEC",
    "EXISTS",
    "EXPIRE",
    "EXPIREAT",
    "EXPIRETIME",
    "FCALL",
    "FCALL_RO",
    "FUNCTION",
    "GEOADD",
    "GEODIST",
    "GEOHASH",
    "GEOPOS",
    "GEORADIUS",
    "GEORADIUSBYMEMBER",
    "GEORADIUSBYMEMBER_RO",
    "GEORADIUS_RO",
    "GEOSEARCH",
    "GEOSEARCHSTORE",
    "GET",
    "GETBIT",
    "GETDEL",
    "GETEX",
    "GETRANGE",
    "GETSET",
    "HDEL",
    "HELLO",
    "HEXISTS",
    "HEXPIRE",
    "HEXPIREAT",
    "HEXPIRETIME",
    "HGET",
    "HGETALL",
    "HGETDEL",
    "HGETEX",
    "HIMPORT",
    "HINCRBY",
    "HINCRBYFLOAT",
    "HKEYS",
    "HLEN",
    "HMGET",
    "HMSET",
    "HOTKEYS",
    "HPERSIST",
    "HPEXPIRE",
    "HPEXPIREAT",
    "HPEXPIRETIME",
    "HPTTL",
    "HRANDFIELD",
    "HSCAN",
    "HSET",
    "HSETEX",
    "HSETNX",
    "HSTRLEN",
    "HTTL",
    "HVALS",
    "INCR",
    "INCRBY",
    "INCRBYFLOAT",
    "INCREX",
    "INFO",
    "KEYS",
    "LASTSAVE",
    "LATENCY",
    "LCS",
    "LINDEX",
    "LINSERT",
    "LLEN",
    "LMOVE",
    "LMOVEM",
    "LMPOP",
    "LOLWUT",
    "LPOP",
    "LPOS",
    "LPUSH",
    "LPUSHX",
    "LRANGE",
    "LREM",
    "LSET",
    "LTRIM",
    "MEMORY",
    "MGET",
    "MIGRATE",
    "MODULE",
    "MOVE",
    "MSET",
    "MSETEX",
    "MSETNX",
    "MULTI",
    "OBJECT",
    "PERSIST",
    "PEXPIRE",
    "PEXPIREAT",
    "PEXPIRETIME",
    "PFADD",
    "PFCOUNT",
    "PFMERGE",
    "PING",
    "PSETEX",
    "PSUBSCRIBE",
    "PTTL",
    "PUBLISH",
    "PUBSUB",
    "PUNSUBSCRIBE",
    "RANDOMKEY",
    "READONLY",
    "READWRITE",
    "RENAME",
    "RENAMENX",
    "RESTORE",
    "ROLE",
    "RPOP",
    "RPOPLPUSH",
    "RPUSH",
    "RPUSHX",
    "SADD",
    "SADDEX",
    "SCAN",
    "SCARD",
    "SCRIPT",
    "SDIFF",
    "SDIFFCARD",
    "SDIFFSTORE",
    "SELECT",
    "SET",
    "SETBIT",
    "SETEX",
    "SETNX",
    "SETRANGE",
    "SEXPIRE",
    "SEXPIREAT",
    "SEXPIRETIME",
    "SINTER",
    "SINTERCARD",
    "SINTERSTORE",
    "SISMEMBER",
    "SLOWLOG",
    "SMEMBERS",
    "SMISMEMBER",
    "SMOVE",
    "SORT",
    "SORT_RO",
    "SPERSIST",
    "SPEXPIRE",
    "SPEXPIREAT",
    "SPEXPIRETIME",
    "SPOP",
    "SPTTL",
    "SPUBLISH",
    "SRANDMEMBER",
    "SREM",
    "SSCAN",
    "SSUBSCRIBE",
    "STRLEN",
    "STTL",
    "SUBSCRIBE",
    "SUBSTR",
    "SUNION",
    "SUNIONCARD",
    "SUNIONSTORE",
    "SUNSUBSCRIBE",
    "SWAPDB",
    "TIME",
    "TOUCH",
    "TTL",
    "TYPE",
    "UNLINK",
    "UNSUBSCRIBE",
    "UNWATCH",
    "VADD",
    "VCARD",
    "VDIM",
    "VEMB",
    "VGETATTR",
    "VINFO",
    "VISMEMBER",
    "VLINKS",
    "VRANDMEMBER",
    "VRANGE",
    "VREM",
    "VSETATTR",
    "VSIM",
    "WAIT",
    "WAITAOF",
    "WATCH",
    "XACK",
    "XACKDEL",
    "XADD",
    "XAUTOCLAIM",
    "XCFGSET",
    "XCLAIM",
    "XDEL",
    "XDELEX",
    "XGROUP",
    "XINFO",
    "XLEN",
    "XNACK",
    "XPENDING",
    "XRANGE",
    "XREAD",
    "XREADGROUP",
    "XREVRANGE",
    "XSETID",
    "XTRIM",
    "ZADD",
    "ZCARD",
    "ZCOUNT",
    "ZDIFF",
    "ZDIFFSTORE",
    "ZINCRBY",
    "ZINTER",
    "ZINTERCARD",
    "ZINTERSTORE",
    "ZLEXCOUNT",
    "ZMOVE",
    "ZMOVEMEMBER",
    "ZMPOP",
    "ZMSCORE",
    "ZPOPMAX",
    "ZPOPMIN",
    "ZRANDMEMBER",
    "ZRANGE",
    "ZRANGEBYLEX",
    "ZRANGEBYSCORE",
    "ZRANGESTORE",
    "ZRANK",
    "ZREM",
    "ZREMRANGEBYLEX",
    "ZREMRANGEBYRANK",
    "ZREMRANGEBYSCORE",
    "ZREVRANGE",
    "ZREVRANGEBYLEX",
    "ZREVRANGEBYSCORE",
    "ZREVRANK",
    "ZSCAN",
    "ZSCORE",
    "ZUNION",
    "ZUNIONSTORE",
    "ARCOUNT",
    "ARDEL",
    "ARDELRANGE",
    "ARGET",
    "ARGETRANGE",
    "ARGREP",
    "ARINFO",
    "ARINSERT",
    "ARLASTITEMS",
    "ARLEN",
    "ARMGET",
    "ARMSET",
    "ARNEXT",
    "AROP",
    "ARRING",
    "ARSCAN",
    "ARSEEK",
    "ARSET",
    "BF.ADD",
    "BF.CARD",
    "BF.DEBUG",
    "BF.EXISTS",
    "BF.INFO",
    "BF.INSERT",
    "BF.LOADCHUNK",
    "BF.MADD",
    "BF.MEXISTS",
    "BF.RESERVE",
    "BF.SCANDUMP",
    "CF.ADD",
    "CF.ADDNX",
    "CF.COMPACT",
    "CF.COUNT",
    "CF.DEBUG",
    "CF.DEL",
    "CF.EXISTS",
    "CF.INFO",
    "CF.INSERT",
    "CF.INSERTNX",
    "CF.LOADCHUNK",
    "CF.MEXISTS",
    "CF.RESERVE",
    "CF.SCANDUMP",
    "CMS.INCRBY",
    "CMS.INFO",
    "CMS.INITBYDIM",
    "CMS.INITBYPROB",
    "CMS.MERGE",
    "CMS.QUERY",
    "FT.ADD",
    "FT.AGGREGATE",
    "FT.ALIASADD",
    "FT.ALIASDEL",
    "FT.ALIASLIST",
    "FT.ALIASUPDATE",
    "FT.ALTER",
    "FT.CREATE",
    "FT.CURSOR",
    "FT.DEL",
    "FT.DICTADD",
    "FT.DICTDEL",
    "FT.DICTDUMP",
    "FT.DROP",
    "FT.EXPLAIN",
    "FT.EXPLAINCLI",
    "FT.GET",
    "FT.HYBRID",
    "FT.INFO",
    "FT.MGET",
    "FT.PROFILE",
    "FT.SAFEADD",
    "FT.SEARCH",
    "FT.SPELLCHECK",
    "FT.SUGADD",
    "FT.SUGDEL",
    "FT.SUGGET",
    "FT.SUGLEN",
    "FT.SYNADD",
    "FT.SYNDUMP",
    "FT.SYNUPDATE",
    "FT.TAGVALS",
    "JSON.ARRAPPEND",
    "JSON.ARRINDEX",
    "JSON.ARRINSERT",
    "JSON.ARRLEN",
    "JSON.ARRPOP",
    "JSON.ARRTRIM",
    "JSON.CLEAR",
    "JSON.DEBUG",
    "JSON.DEL",
    "JSON.FORGET",
    "JSON.GET",
    "JSON.MERGE",
    "JSON.MGET",
    "JSON.MSET",
    "JSON.NUMINCRBY",
    "JSON.NUMMULTBY",
    "JSON.NUMPOWBY",
    "JSON.OBJKEYS",
    "JSON.OBJLEN",
    "JSON.RESP",
    "JSON.SET",
    "JSON.STRAPPEND",
    "JSON.STRLEN",
    "JSON.TOGGLE",
    "JSON.TYPE",
    "TDIGEST.ADD",
    "TDIGEST.BYRANK",
    "TDIGEST.BYREVRANK",
    "TDIGEST.CDF",
    "TDIGEST.CREATE",
    "TDIGEST.INFO",
    "TDIGEST.MAX",
    "TDIGEST.MERGE",
    "TDIGEST.MIN",
    "TDIGEST.QUANTILE",
    "TDIGEST.RANK",
    "TDIGEST.RESET",
    "TDIGEST.REVRANK",
    "TDIGEST.TRIMMED_MEAN",
    "TOPK.ADD",
    "TOPK.COUNT",
    "TOPK.INCRBY",
    "TOPK.INFO",
    "TOPK.LIST",
    "TOPK.QUERY",
    "TOPK.RESERVE",
    "TS.ADD",
    "TS.ALTER",
    "TS.CREATE",
    "TS.CREATERULE",
    "TS.DECRBY",
    "TS.DEL",
    "TS.DELETERULE",
    "TS.GET",
    "TS.INCRBY",
    "TS.INFO",
    "TS.MADD",
    "TS.MGET",
    "TS.MRANGE",
    "TS.MREVRANGE",
    "TS.NRANGE",
    "TS.NREVRANGE",
    "TS.QUERYINDEX",
    "TS.QUERYLABELS",
    "TS.RANGE",
    "TS.READ",
    "TS.REVRANGE",
  ];

  function fillCommandList(selector) {
    var list = $(selector);
    list.empty();
    COMMANDS.forEach(function (name) {
      $("<option>").attr("value", name).appendTo(list);
    });
  }

  // Lua node: starter templates. Switching mode swaps only a pristine editor.
  var SCRIPT_TEMPLATE = "\nreturn nil";
  var FUNCTION_TEMPLATE = [
    "#!lua name=mylib",
    "",
    "redis.register_function('myfunc', function(keys, args)",
    "  return 'Hello, world!'",
    "end)",
  ].join("\n");

  function seedTemplateForMode(editor, isFunction) {
    if (!editor) {
      return;
    }
    var current = editor.getValue().trim();
    if (isFunction && (current === "" || current === SCRIPT_TEMPLATE.trim())) {
      editor.setValue(FUNCTION_TEMPLATE, -1);
      if (!/\S/.test($("#node-input-fname").val() || "")) {
        // trigger("change") makes Node-RED revalidate, so the required-field style clears.
        $("#node-input-fname").val("myfunc").trigger("change");
      }
    } else if (!isFunction && current === FUNCTION_TEMPLATE.trim()) {
      editor.setValue(SCRIPT_TEMPLATE, -1);
    }
  }

  // The function name is mandatory in Function mode.
  function validateLuaFname(value, savedMode) {
    var mode = $("#node-input-mode").length ? $("#node-input-mode").val() : savedMode;
    return (mode || "script") !== "function" || /\S/.test(value || "");
  }

  // Library "fields". Checkbox getters return strings: Node-RED calls text.replace() on them.
  function checkboxField(name) {
    var selector = "#node-input-" + name;
    return {
      name: name,
      get: function () {
        return $(selector).is(":checked") ? "true" : "false";
      },
      set: function (val) {
        $(selector).prop("checked", val === "true");
      },
    };
  }

  function luaLibraryFields(onModeChange) {
    return [
      "name",
      "keyval",
      "fname",
      {
        name: "mode",
        get: function () {
          return $("#node-input-mode").val();
        },
        set: function (val) {
          $("#node-input-mode").val(val || "script");
          onModeChange();
        },
      },
      checkboxField("stored"),
      checkboxField("readonly"),
      checkboxField("block"),
    ];
  }

  return {
    COMMANDS: COMMANDS,
    SCRIPT_TEMPLATE: SCRIPT_TEMPLATE,
    FUNCTION_TEMPLATE: FUNCTION_TEMPLATE,
    asNumber: asNumber,
    cleanKnownClusterNodeKeys: cleanKnownClusterNodeKeys,
    cleanKnownSentinelKeys: cleanKnownSentinelKeys,
    cleanKnownSingleKeys: cleanKnownSingleKeys,
    extractSecrets: extractSecrets,
    fillCommandList: fillCommandList,
    formatEndpoint: formatEndpoint,
    luaLibraryFields: luaLibraryFields,
    mergeSecrets: mergeSecrets,
    parseEndpoint: parseEndpoint,
    parseSecrets: parseSecrets,
    seedTemplateForMode: seedTemplateForMode,
    validateLuaFname: validateLuaFname,
  };
})();

if (typeof module !== "undefined") {
  module.exports = RedisEditor;
}
