"use strict";

// Self-check of the editor coverage gate. Needs no browser and no Redis.
const { describe, it } = require("node:test");
const assert = require("node:assert");
const { collectLines, RESOURCE_PATH } = require("./check-editor-coverage");

const SOURCE = "var a = 1;\n";
const url = `http://127.0.0.1:1880${RESOURCE_PATH}`;
const full = [{ ranges: [{ startOffset: 0, endOffset: SOURCE.length, count: 1 }] }];

describe("editor coverage gate", () => {
  it("accepts a matching entry", async () => {
    const { entryCount } = await collectLines([{ url, source: SOURCE, functions: full }], SOURCE);
    assert.strictEqual(entryCount, 1);
  });

  it("rejects an entry for an unrelated URL", async () => {
    const entry = { url: "http://127.0.0.1:1880/other/redis-editor.js", source: SOURCE };
    await assert.rejects(collectLines([{ ...entry, functions: full }], SOURCE));
  });

  it("rejects an entry whose source is not the current file", async () => {
    await assert.rejects(collectLines([{ url, source: "var b;\n", functions: full }], SOURCE));
  });

  it("rejects an entry with no V8 ranges", async () => {
    await assert.rejects(collectLines([{ url, source: SOURCE, functions: [] }], SOURCE));
  });

  it("rejects zero-width and out-of-bounds ranges", async () => {
    const zero = [{ ranges: [{ startOffset: 0, endOffset: 0, count: 1 }] }];
    const beyond = [{ ranges: [{ startOffset: 0, endOffset: SOURCE.length + 5, count: 1 }] }];
    await assert.rejects(collectLines([{ url, source: SOURCE, functions: zero }], SOURCE));
    await assert.rejects(collectLines([{ url, source: SOURCE, functions: beyond }], SOURCE));
  });

  it("rejects an invalid nested range next to a valid root", async () => {
    const root = { startOffset: 0, endOffset: SOURCE.length, count: 1 };
    for (const bad of [
      { startOffset: -1, endOffset: 3, count: 1 },
      { startOffset: 0.5, endOffset: 3, count: 1 },
      { startOffset: 1, endOffset: Number.NaN, count: 1 },
    ]) {
      const functions = [{ ranges: [root, bad] }];
      await assert.rejects(collectLines([{ url, source: SOURCE, functions }], SOURCE));
    }
  });

  it("rejects a first range that does not cover the whole script", async () => {
    const partial = [{ ranges: [{ startOffset: 0, endOffset: 3, count: 1 }] }];
    await assert.rejects(collectLines([{ url, source: SOURCE, functions: partial }], SOURCE));
  });

  it("rejects a function without a ranges array instead of throwing a TypeError", async () => {
    await assert.rejects(
      collectLines([{ url, source: SOURCE, functions: [{}] }], SOURCE),
      (err) => !(err instanceof TypeError)
    );
  });

  it("rejects an empty entry list", async () => {
    await assert.rejects(collectLines([], SOURCE));
  });
});
