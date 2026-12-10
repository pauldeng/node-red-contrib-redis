"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { scan } = require("./check-async-style");

const rules = (src, ext) => scan(src, ext).map((f) => f.rule);

test("A1 .then in a string is not flagged", () => {
  assert.deepEqual(rules('const s = "a.then(b)"; const t = `x.then(y)`;'), []);
});

test("A1 .then after a URL string is flagged", () => {
  assert.deepEqual(rules('fetch("https://x.test/a").then(f);'), ["A1"]);
});

test("block and line comments are not flagged", () => {
  assert.deepEqual(rules("/* new Promise(r) \n .then(x) */\n// p.then(y)\nconst a = 1;"), []);
});

test("} catch (err) { is not flagged", () => {
  assert.deepEqual(rules("try {\n  f();\n} catch (err) {\n  g(err);\n}"), []);
});

test("annotated setTimeout is not flagged", () => {
  assert.deepEqual(rules("setTimeout(f, 1); // async-style: debounce\n"), []);
  assert.deepEqual(rules("setTimeout(f, 1);\n"), ["A2"]);
});

test("annotated new Promise is still flagged", () => {
  assert.deepEqual(rules("new Promise((r) => r()); // async-style: bridge\n"), ["A1"]);
});

test("code inside a template expression is scanned", () => {
  assert.deepEqual(rules("const s = `a ${p.then(x)} b`;"), ["A1"]);
});

test("regex literal with a quote does not hide later code", () => {
  assert.deepEqual(rules('const r = /"/; p.then(x);'), ["A1"]);
});

test("multiline .then() call is flagged", () => {
  assert.deepEqual(rules("p\n  .then(\n    (x) => x\n  );"), ["A1"]);
});

test("division before setTimeout is flagged", () => {
  assert.deepEqual(rules("count++ / setTimeout(fn, 1);"), ["A2"]);
});

test("regex literal after if (...) is not a call", () => {
  assert.deepEqual(rules("if (ok) /p.then(x)/.test(s);"), []);
});

test("annotation on the previous line exempts a timer", () => {
  assert.deepEqual(rules("// async-style: deadline\nsetTimeout(f, 1);"), []);
});

test("a file that does not parse is a violation", () => {
  assert.deepEqual(rules("const = ;"), ["parse"]);
});

test("shell: sleep is flagged unless annotated", () => {
  assert.deepEqual(rules("while true; do\n  sleep 1\ndone\n", ".sh"), ["A2"]);
  assert.deepEqual(rules("sleep 1 # async-style: backoff\n", ".sh"), []);
  assert.deepEqual(rules("# sleep 1\necho nosleep\n", ".sh"), []);
});

test("html: only script blocks are scanned", () => {
  const html =
    '<script type="text/html" data-template-name="x">p.then(a)</script>\n' +
    "<p>new Promise(</p>\n<script>\nsleep(1);\n</script>";
  assert.deepEqual(scan(html, ".html"), [{ line: 4, rule: "A2", what: "timer or sleep" }]);
});

test("globalThis.Promise helpers and constructor are flagged", () => {
  assert.deepEqual(rules("globalThis.Promise.all([]);"), ["A1"]);
  assert.deepEqual(rules("new globalThis.Promise(() => {});"), ["A1"]);
});

test("timers/promises is flagged however it is aliased", () => {
  assert.deepEqual(rules('const { setTimeout: wait } = require("node:timers/promises");'), ["A2"]);
  assert.deepEqual(rules('import { setTimeout as wait } from "timers/promises";', ".mjs"), ["A2"]);
});

test("shell: sleep is a command word, not text", () => {
  assert.deepEqual(rules("      run: /bin/sleep 2\n", ".yml"), ["A2"]);
  assert.deepEqual(rules("      - run: x && sleep 2\n", ".yml"), ["A2"]);
  assert.deepEqual(rules('      run: echo "Do not sleep here"\n', ".yml"), []);
});

test("shell: quoted and array YAML commands, and keywords only at command position", () => {
  assert.deepEqual(rules('      run: "sleep 2"\n', ".yml"), ["A2"]);
  assert.deepEqual(rules('    command: ["sleep", "2"]\n', ".yml"), ["A2"]);
  assert.deepEqual(rules("echo then sleep 2\n", ".sh"), []);
  assert.deepEqual(rules("if x; then sleep 2; fi\n", ".sh"), ["A2"]);
});

test("shell: separators and comments inside quotes are text", () => {
  assert.deepEqual(rules('      run: echo "before; sleep 2"\n', ".yml"), []);
  assert.deepEqual(rules('      run: echo "example # hash"; sleep 2\n', ".yml"), ["A2"]);
});
