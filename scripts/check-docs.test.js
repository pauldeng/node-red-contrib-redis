"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { check } = require("./check-docs");

// files: path -> content, in a temp repo with a package.json and docs/A.md.
async function run(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "check-docs-"));
  try {
    await fs.mkdir(path.join(root, "docs"));
    await fs.mkdir(path.join(root, "lib"));
    await fs.writeFile(path.join(root, "lib", "x.js"), "");
    await fs.writeFile(path.join(root, "package.json"), '{"scripts":{"test":"x","lint":"x"}}');
    await fs.writeFile(path.join(root, "docs", "A.md"), "# A\n\n## Two words\n\n## Two words\n");
    for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(root, f), text);
    return await check(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("clean doc has no violations", async () => {
  const md =
    '# Top\n\n[a](docs/A.md#two-words-1) [t](docs/A.md "title") [s](#top) [w](https://x.test)\n`npm test` `npm run lint` `lib/x.js`\n';
  assert.deepEqual(await run({ "README.md": md }), []);
});

test("bad link, script and path are reported", async () => {
  const bad = await run({ "README.md": "[a](docs/Nope.md)\n`npm run nope`\n`lib/nope.js`\n" });
  assert.equal(bad.length, 3);
  assert.match(bad[0], /broken link/);
  assert.match(bad[1], /unknown npm script/);
  assert.match(bad[2], /missing path/);
});

test("bad anchors, same file and cross file", async () => {
  const bad = await run({ "README.md": "# Top\n[a](#nope) [b](docs/A.md#nope)\n" });
  assert.equal(bad.length, 2);
  assert.match(bad[0], /broken anchor/);
});

test("fenced code hides links and paths, but not npm names", async () => {
  const md =
    "````\n[a](nope.md) `lib/nope.js`\n```\nstill fenced `lib/nope.js`\n````\n```sh\nnpm run nope\n```\n";
  const bad = await run({ "README.md": md });
  assert.equal(bad.length, 1);
  assert.match(bad[0], /unknown npm script/);
});

test("inline code hides a link", async () => {
  assert.deepEqual(await run({ "README.md": "`[a](nope.md)`\n" }), []);
});

test("docs-relative links and ../ paths resolve from the doc folder", async () => {
  const ok = await run({
    "docs/B.md": "[a](A.md) [r](../README.md) `../lib/x.js`\n",
    "README.md": "",
  });
  assert.deepEqual(ok, []);
  const bad = await run({ "docs/B.md": "`../lib/nope.js` `lib/x.js`\n", "README.md": "" });
  assert.equal(bad.length, 1);
  // a single segment after ./ or ../ is still a path
  const one = await run({ "docs/B.md": "`../README.md` `../nope.js` `./B.md`\n", "README.md": "" });
  assert.equal(one.length, 1);
  assert.match(one[0], /nope\.js/);
});

test("PLAN.md and DESIGN.md are skipped", async () => {
  const md = "[a](nope.md)\n";
  assert.deepEqual(await run({ "docs/PLAN.md": md, "docs/DESIGN.md": md }), []);
});
