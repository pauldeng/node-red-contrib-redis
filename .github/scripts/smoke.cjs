// Starts a Node-RED runtime from a userDir that has node-red and the packed package installed,
// and checks that the package registered every node type without an error. No Redis is needed.
// RED.start() resolves when the nodes and flows are loaded, so there is nothing to wait for.
const http = require("http");
const path = require("path");

const userDir = path.resolve(process.argv[2]);
const pkgName = process.argv[3];
const expected = [
  "redis-config",
  "redis-in",
  "redis-out",
  "redis-command",
  "redis-lua-script",
  "redis-instance",
];

async function main() {
  const RED = require(path.join(userDir, "node_modules", "node-red"));
  RED.init(http.createServer(), {
    userDir,
    httpAdminRoot: false,
    httpNodeRoot: false,
    logging: { console: { level: "warn" } },
  });
  await RED.start();
  const list = await RED.runtime.nodes.getNodeList({});
  const sets = list.filter((set) => set.module === pkgName);
  const types = sets.flatMap((set) => set.types);
  // types comes from the editor templates; getType proves each runtime constructor registered.
  const missing = expected.filter(
    (type) => !types.includes(type) || typeof RED.nodes.getType(type) !== "function"
  );
  const bad = sets.filter((set) => set.err || !set.enabled);
  if (sets.length === 0 || missing.length > 0 || bad.length > 0) {
    throw new Error(
      `Node-RED did not load ${pkgName}: missing [${missing}], errors ${JSON.stringify(bad)}`
    );
  }
  console.log(`Node-RED loaded ${pkgName}: ${types.join(", ")}`);
  await RED.stop();
}

(async () => {
  try {
    await main();
    process.exit(0);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
})();
