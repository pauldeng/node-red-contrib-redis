#!/usr/bin/env node
"use strict";

// Owner rules A1 and A2 (AGENTS.md and docs/TESTING.md):
// A1: async/await with try/catch only. No Promise constructor, no Promise.* helpers, no
//     .then/.catch/.finally calls. Nothing exempts A1.
// A2: no sleep, fixed delay or poll interval. A wait is an event with a deadline
//     (AbortSignal.timeout). A timer is allowed only as a deadline, a retry backoff or a
//     debounce: put `// async-style: <reason>` on the same or the previous line. The comment
//     exempts A2 only. In shell and YAML the comment is `# async-style: <reason>`.
// JavaScript is parsed with acorn, so comments, strings and regex literals cannot confuse the
// check. .html files are checked in their JavaScript <script> blocks. A file that does not
// parse is a violation. Shell files, workflow files and Compose files get an A2 line check.
// This is a guard rail for the common forms, not a proof: aliasing and indirection can still
// hide a violation, and code review catches the rest.
// Usage: node scripts/check-async-style.js [file or folder ...]. Exit code 1 on a violation.
const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");
const walk = require("acorn-walk");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_PATHS = [
  "redis.js",
  "redis.html",
  "lib",
  "resources",
  "scripts",
  "test",
  "test/deployments",
  ".github",
];
const SKIP_DIRS = new Set(["node_modules", "deployments", ".git"]);
const JS_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".html"]);
const PROMISE_HELPERS = new Set([
  "all",
  "allSettled",
  "any",
  "race",
  "resolve",
  "reject",
  "withResolvers",
  "try",
]);
const CHAIN_METHODS = new Set(["then", "catch", "finally"]);
const TIMERS = new Set(["setTimeout", "setInterval", "sleep"]);
const ALLOW = /^\s*async-style:\s*\S/;

const TIMERS_MODULE = /^(node:)?timers\/promises$/;
const isName = (node, name) => node?.type === "Identifier" && node.name === name;
// `x.Promise`, as in globalThis.Promise.
const isPromiseMember = (node) => node.type === "MemberExpression" && propName(node) === "Promise";
// Property name of `a.b` or `a["b"]`, else undefined.
function propName(member) {
  if (!member.computed) {
    return member.property.name;
  }
  return member.property.type === "Literal" ? String(member.property.value) : undefined;
}

// Parses one piece of JavaScript and returns [{ line, rule, what }]. Lines are 1-based and
// shifted by `lineOffset` (for a <script> block inside an .html file).
function scanJs(code, { module = false, lineOffset = 0 } = {}) {
  const allowed = new Set();
  let ast;
  try {
    ast = acorn.parse(code, {
      ecmaVersion: "latest",
      sourceType: module ? "module" : "script",
      allowHashBang: true,
      allowReturnOutsideFunction: true,
      locations: true,
      onComment(block, text, start, end, startLoc, endLoc) {
        if (!block && ALLOW.test(text)) {
          allowed.add(endLoc.line);
        }
      },
    });
  } catch (err) {
    return [{ line: (err.loc?.line ?? 1) + lineOffset, rule: "parse", what: err.message }];
  }
  const found = [];
  const add = (node, rule, what) => {
    const line = node.loc.start.line;
    if (rule === "A2" && (allowed.has(line) || allowed.has(line - 1))) {
      return;
    }
    found.push({ line: line + lineOffset, rule, what });
  };
  walk.simple(ast, {
    NewExpression(node) {
      if (isName(node.callee, "Promise") || isPromiseMember(node.callee)) {
        add(node, "A1", "Promise constructor");
      }
    },
    MemberExpression(node) {
      if (
        (isName(node.object, "Promise") || isPromiseMember(node.object)) &&
        PROMISE_HELPERS.has(propName(node))
      ) {
        add(node, "A1", "Promise.*");
      }
    },
    ImportDeclaration(node) {
      if (TIMERS_MODULE.test(node.source.value)) {
        add(node, "A2", "timers/promises import");
      }
    },
    ImportExpression(node) {
      if (node.source.type === "Literal" && TIMERS_MODULE.test(node.source.value)) {
        add(node, "A2", "timers/promises import");
      }
    },
    CallExpression(node) {
      const callee = node.callee;
      if (
        isName(callee, "require") &&
        node.arguments[0]?.type === "Literal" &&
        TIMERS_MODULE.test(node.arguments[0].value)
      ) {
        add(node, "A2", "timers/promises import");
      } else if (callee.type === "MemberExpression") {
        const name = propName(callee);
        if (CHAIN_METHODS.has(name)) {
          add(node, "A1", `.${name}() chain`);
        } else if (TIMERS.has(name)) {
          add(node, "A2", "timer or sleep");
        }
      } else if (callee.type === "Identifier" && TIMERS.has(callee.name)) {
        add(node, "A2", "timer or sleep");
      }
    },
  });
  return found;
}

// The JavaScript <script> blocks of an .html file (no type, or a JavaScript type). Editor
// templates (text/html, text/x-red) are not code.
function scanHtml(html) {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].flatMap((m) => {
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(m[1])?.[1] ?? "text/javascript";
    if (!/^(text\/javascript|module|application\/javascript)$/i.test(type)) {
      return [];
    }
    const start = m.index + m[0].indexOf(">") + 1;
    return scanJs(m[2], {
      module: type.toLowerCase() === "module",
      lineOffset: html.slice(0, start).split("\n").length - 1,
    });
  });
}

// Shell, workflow and Compose files: a line with `sleep` is a fixed delay (A2). The mark
// `# async-style: <reason>` on the same or the previous line exempts it.
function scanShell(text) {
  const lines = text.split("\n");
  const found = [];
  const mark = (l) => /#\s*async-style:\s*\S/.test(l ?? "");
  // `then`/`do`/`else` count as keywords only at a command position (line start or after ; & |).
  const command = /(^|[;&|]\s*)((then|do|else)\s+)?(\/(usr\/)?bin\/)?sleep(\s|$)/;
  lines.forEach((raw, i) => {
    let code = raw.replace(/^\s*(-\s+)?/, "");
    // A YAML scalar after run:/command:/entrypoint: may be quoted or a flow array.
    const field = /^(run|command|entrypoint):\s*(?:[|>]-?\s*)?(.*)$/.exec(code);
    if (field) {
      const value = field[2].trim();
      const quoted = /^(["'])(.*)\1\s*(#.*)?$/.exec(value);
      const array = /^\[\s*(["'])(.*?)\1/.exec(value);
      code = quoted ? quoted[2] : array ? array[2] : value;
    }
    // Quoted text and comments are not commands: blank quotes first, then cut the comment.
    code = code.replace(/"[^"]*"|'[^']*'/g, '""').replace(/(^|\s)#.*$/, "");
    if (command.test(code) && !mark(raw) && !mark(lines[i - 1])) {
      found.push({ line: i + 1, rule: "A2", what: "sleep" });
    }
  });
  return found;
}

// Returns [{ line (1-based), rule, what }] for one file's text. `ext` is the file extension.
function scan(text, ext = ".js") {
  if (ext === ".html") {
    return scanHtml(text);
  }
  if (ext === ".sh" || ext === ".yml" || ext === ".yaml") {
    return scanShell(text);
  }
  return scanJs(text, { module: ext === ".mjs" });
}

function wanted(file) {
  const ext = path.extname(file);
  if (JS_EXTENSIONS.has(ext) || ext === ".sh") {
    return true;
  }
  // Workflow files and Compose files only: other YAML is not code.
  return (
    (ext === ".yml" || ext === ".yaml") &&
    (/^compose\.ya?ml$/.test(path.basename(file)) ||
      file.split(path.sep).join("/").includes(".github/workflows/"))
  );
}

function files(target) {
  const abs = path.resolve(ROOT, target);
  if (!fs.existsSync(abs)) {
    return [];
  }
  if (fs.statSync(abs).isFile()) {
    return [abs];
  }
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(abs, entry.name);
    if (entry.isDirectory()) {
      return SKIP_DIRS.has(entry.name) ? [] : files(full);
    }
    return wanted(full) ? [full] : [];
  });
}

function main() {
  const targets = process.argv.slice(2);
  let count = 0;
  for (const file of (targets.length ? targets : DEFAULT_PATHS).flatMap(files)) {
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n");
    for (const { line, rule, what } of scan(text, path.extname(file))) {
      console.log(
        `${path.relative(ROOT, file)}:${line}: ${rule} ${what}: ${lines[line - 1]?.trim()}`
      );
      count++;
    }
  }
  console.log(`${count} async-style violation(s)`);
  process.exitCode = count ? 1 : 0;
}

if (require.main === module) {
  main();
}

module.exports = { scan };
