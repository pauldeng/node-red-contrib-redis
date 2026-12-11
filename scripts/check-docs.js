#!/usr/bin/env node
"use strict";

// Doc check. For each Markdown file in the repo root and docs/ (not PLAN.md, DESIGN.md,
// plan-reviews/): relative links and their #anchors must exist, `npm run X` and `npm test` must
// name a package.json script, and backticked repo paths must exist.

const fs = require("node:fs/promises");
const path = require("node:path");

const SKIP = new Set(["PLAN.md", "DESIGN.md"]);
const PATH_START = /^(\.{1,2}\/)*(test|scripts|lib|docs|resources|examples|icons|\.github)\//;
const FILE_LIKE = /^(?:(?:\.{1,2}\/)+|[\w-][\w./-]*\/)[\w./-]*\.[A-Za-z0-9]+$/;
const FENCE = /^\s*(`{3,}|~{3,})/;

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function listDocs(root) {
  const files = [];
  for (const dir of [root, path.join(root, "docs")]) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith(".md") && !SKIP.has(e.name)) {
        files.push(path.join(dir, e.name));
      }
    }
  }
  return files;
}

// Run fn(line, index, fenced) for each line. Track fences by marker character and length.
function eachLine(text, fn) {
  let fence = null;
  text.split("\n").forEach((line, i) => {
    const m = FENCE.exec(line);
    if (m) {
      if (!fence) {
        fence = m[1];
        return;
      }
      if (m[1][0] === fence[0] && m[1].length >= fence.length && /^\s*[`~]+\s*$/.test(line)) {
        fence = null;
        return;
      }
    }
    fn(line, i, fence !== null);
  });
}

function slug(heading) {
  return heading
    .trim()
    .replace(/`/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

const anchorCache = new Map();
async function anchorsOf(file) {
  if (anchorCache.has(file)) return anchorCache.get(file);
  const seen = new Map();
  const set = new Set();
  eachLine(await fs.readFile(file, "utf8"), (line, _i, fenced) => {
    const m = !fenced && /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) return;
    const base = slug(m[1].replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"));
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    set.add(n ? `${base}-${n}` : base);
  });
  anchorCache.set(file, set);
  return set;
}

async function checkFile(root, file, scripts) {
  const bad = [];
  const rel = path.relative(root, file);
  const dir = path.dirname(file);
  const lines = [];
  eachLine(await fs.readFile(file, "utf8"), (line, i, fenced) => lines.push({ line, i, fenced }));
  for (const { line, i, fenced } of lines) {
    const where = `${rel}:${i + 1}`;
    for (const m of line.matchAll(/npm (?:run(?:-script)? ([\w:.-]+)|(test))\b/g)) {
      const name = m[1] || m[2];
      if (!Object.hasOwn(scripts, name)) bad.push(`${where}: unknown npm script "${name}"`);
    }
    if (fenced) continue;
    const prose = line.replace(/`[^`]*`/g, "");
    for (const m of prose.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(m[1])) continue;
      const [target, anchor] = m[1].split("#");
      const targetFile = target ? path.resolve(dir, target) : file;
      if (!(await exists(targetFile))) {
        bad.push(`${where}: broken link "${m[1]}"`);
      } else if (anchor && targetFile.endsWith(".md")) {
        if (!(await anchorsOf(targetFile)).has(anchor.toLowerCase())) {
          bad.push(`${where}: broken anchor "${m[1]}"`);
        }
      }
    }
    for (const m of line.matchAll(/`([^`\s]+)`/g)) {
      const p = m[1];
      if (/[*<>{}$:|()=,]/.test(p) || (!PATH_START.test(p) && !FILE_LIKE.test(p))) continue;
      const abs = /^\.{1,2}\//.test(p) ? path.resolve(dir, p) : path.join(root, p);
      if (!(await exists(abs))) bad.push(`${where}: missing path "${p}"`);
    }
  }
  return bad;
}

async function check(root) {
  anchorCache.clear();
  const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const bad = [];
  for (const file of await listDocs(root)) {
    bad.push(...(await checkFile(root, file, pkg.scripts || {})));
  }
  return bad;
}

module.exports = { check };

if (require.main === module) {
  (async () => {
    try {
      const bad = await check(path.resolve(__dirname, ".."));
      for (const b of bad) console.error(b);
      process.exit(bad.length ? 1 : 0);
    } catch (err) {
      console.error(err);
      process.exit(2);
    }
  })();
}
