// Prints the GitHub Release notes for one version: install lines, the files on the release,
// and the CHANGELOG.md entry of that version. Use: node scripts/release-notes.js 4.0.0
const fs = require("node:fs/promises");
const path = require("node:path");

async function releaseNotes(version, root = path.join(__dirname, "..")) {
  const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const changelog = await fs.readFile(path.join(root, "CHANGELOG.md"), "utf8");
  const lines = changelog.split(/\r?\n/);
  // Lines in a fenced code block are not headings. A fence (GFM) opens with 3 or more ` or ~
  // and closes with the same character, at least as many, and nothing after it.
  let open = null;
  const inFence = lines.map((l) => {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    if (open) {
      if (m && m[1][0] === open[0] && m[1].length >= open.length && m[2].trim() === "") {
        open = null;
      }
      return true;
    }
    if (m && !(m[1][0] === "`" && m[2].includes("`"))) {
      open = m[1];
      return true;
    }
    return false;
  });
  const heading = (i, prefix) => !inFence[i] && lines[i].startsWith(prefix);
  const start = lines.findIndex((_, i) => heading(i, `## [${version}]`));
  if (start === -1) {
    throw new Error(`CHANGELOG.md has no entry for ${version}`);
  }
  const end = lines.findIndex((_, i) => i > start && heading(i, "## "));
  const entry = lines
    .map((l, i) => (heading(i, "### ") ? `#${l}` : l)) // headings one level down, under "Changes"
    .slice(start + 1, end === -1 ? undefined : end)
    .join("\n")
    .replace(/^\s*\n|\n\s*$/g, ""); // blank lines only, not the indent of the first line
  const tgz = `${pkg.name.replace("@", "").replace("/", "-")}-${version}.tgz`;
  return [
    `npm: [\`${pkg.name}\`](https://www.npmjs.com/package/${pkg.name}/v/${version})`,
    "",
    "## Install",
    "",
    "In your Node-RED user directory, install the package. Then restart Node-RED.",
    "",
    "```",
    `npm install ${pkg.name}@${version}`,
    "```",
    "",
    "## Files",
    "",
    `- \`${tgz}\`: the package that npm publishes, byte for byte.`,
    "- `SHA256SUMS`: the checksum of the tarball. To verify it, run `sha256sum -c SHA256SUMS`.",
    "",
    "## Changes",
    "",
    entry,
    "",
  ].join("\n");
}

async function main() {
  const version = process.argv[2];
  if (!/^\d+\.\d+\.\d+$/.test(version || "")) {
    console.error("Use: node scripts/release-notes.js <X.Y.Z>");
    process.exitCode = 1;
    return;
  }
  try {
    process.stdout.write(await releaseNotes(version));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = { releaseNotes };
