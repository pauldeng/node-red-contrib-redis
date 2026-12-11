"use strict";

// Run after `npm run test:playwright`. Merges the raw V8 coverage that the Playwright tests
// wrote for resources/redis-editor.js and fails when line coverage is below the threshold.
// It ignores entries for other URLs or for another version of the file. No valid data fails.
const fs = require("fs");
const path = require("path");
const v8toIstanbul = require("v8-to-istanbul");

const ROOT = path.resolve(__dirname, "../..");
const FILE = path.join(ROOT, "resources", "redis-editor.js");
const DATA_DIR = path.join(ROOT, "test-results", "editor-coverage");
const RESOURCE_PATH = "/resources/@pauldeng/node-red-contrib-redis/redis-editor.js";
const MIN_LINES = 85;

function isValidEntry(entry, currentSource) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(entry.url).pathname);
  } catch {
    return false;
  }
  if (pathname !== RESOURCE_PATH || entry.source !== currentSource) {
    return false;
  }
  const length = currentSource.length;
  const ranges = (entry.functions || []).flatMap((fn) => fn.ranges || []);
  const inBounds = ranges.every(
    (r) =>
      Number.isInteger(r.startOffset) &&
      Number.isInteger(r.endOffset) &&
      r.startOffset >= 0 &&
      r.startOffset < r.endOffset &&
      r.endOffset <= length
  );
  // The first function is the script itself. Its first range covers the whole file.
  const root = entry.functions?.[0]?.ranges?.[0];
  return (
    ranges.length > 0 && inBounds && root && root.startOffset === 0 && root.endOffset === length
  );
}

// Returns { hits: Map(line -> covered), entryCount }. Throws when no valid entry exists.
async function collectLines(entries, currentSource) {
  const hits = new Map();
  let entryCount = 0;
  for (const entry of entries) {
    if (!isValidEntry(entry, currentSource)) {
      continue;
    }
    entryCount += 1;
    const converter = v8toIstanbul(FILE, 0, { source: entry.source });
    await converter.load();
    converter.applyCoverage(entry.functions);
    const { statementMap, s: counts } = converter.toIstanbul()[FILE];
    for (const id of Object.keys(statementMap)) {
      const line = statementMap[id].start.line;
      hits.set(line, Boolean(hits.get(line)) || counts[id] > 0);
    }
  }
  if (entryCount === 0) {
    throw new Error("No valid editor coverage data (URL, source text, or ranges do not match)");
  }
  return { hits, entryCount };
}

async function main() {
  const files = fs.existsSync(DATA_DIR)
    ? fs.readdirSync(DATA_DIR).filter((name) => name.endsWith(".json"))
    : [];
  const entries = files.flatMap((name) =>
    JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), "utf8"))
  );
  const { hits, entryCount } = await collectLines(entries, fs.readFileSync(FILE, "utf8"));
  const covered = [...hits.values()].filter(Boolean).length;
  const percent = (covered / hits.size) * 100;
  const missed = [...hits.entries()].filter(([, hit]) => !hit).map(([line]) => line);
  console.log(
    `resources/redis-editor.js lines: ${percent.toFixed(1)} % (${covered}/${hits.size})` +
      ` from ${entryCount} page run(s)`
  );
  if (missed.length > 0) {
    console.log(`Uncovered lines: ${missed.sort((a, b) => a - b).join(", ")}`);
  }
  if (percent < MIN_LINES) {
    throw new Error(`Editor line coverage ${percent.toFixed(1)} % is below ${MIN_LINES} %`);
  }
}

async function run() {
  try {
    await main();
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  run();
}

module.exports = { collectLines, RESOURCE_PATH };
