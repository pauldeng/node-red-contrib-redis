// Reads the `npm pack --json` output, checks the file allowlist, prints the tarball file name.
const manifest = (() => {
  const parsed = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8"));
  // npm <12 prints a top-level array; npm 12+ prints an object keyed by package name.
  return Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
})();
const allowed =
  /^(CHANGELOG\.md|LICENSE|README\.md|package\.json|redis\.(?:js|html))$|^(?:icons|resources|examples|lib|docs\/assets\/readme)\//;
const paths = manifest.files.map((file) => file.path);
const unexpected = paths.filter((file) => !allowed.test(file));
const missing = [
  "package.json",
  "redis.js",
  "redis.html",
  "resources/redis-editor.js",
  "lib/args.js",
  "lib/connections.js",
  "lib/diagnostics.js",
].filter((file) => !paths.includes(file));
if (missing.length > 0) {
  throw new Error(`Missing package files: ${missing.join(", ")}`);
}
if (unexpected.length > 0) {
  throw new Error(`Unexpected package files: ${unexpected.join(", ")}`);
}
console.error(`Verified ${manifest.entryCount} package files`);
console.log(manifest.filename);
