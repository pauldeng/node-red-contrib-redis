const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { releaseNotes } = require("./release-notes");

async function repo(changelog) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "notes-"));
  after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "@a/b" }));
  await fs.writeFile(path.join(dir, "CHANGELOG.md"), changelog);
  return dir;
}

test("takes only the entry of the version, with headings one level down", async () => {
  const dir = await repo(
    "# Changelog\n\n## [2.0.0] - 2026-01-02\n\n### Fixed\n\n- two\n\n## [1.0.0] - 2026-01-01\n\n- one\n"
  );
  const notes = await releaseNotes("2.0.0", dir);
  assert.match(notes, /npm install @a\/b@2\.0\.0/);
  assert.match(notes, /`a-b-2\.0\.0\.tgz`/);
  assert.match(notes, /#### Fixed\n\n- two/);
  assert.doesNotMatch(notes, /- one/);
});

test("the last entry runs to the end of the file", async () => {
  const dir = await repo("# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- one\n");
  assert.match(await releaseNotes("1.0.0", dir), /- one\n$/);
});

test("a version with no entry is an error", async () => {
  const dir = await repo("# Changelog\n\n## [1.0.0] - 2026-01-01\n");
  await assert.rejects(releaseNotes("9.9.9", dir), /no entry for 9\.9\.9/);
});

test("matches only a level-2 heading, also at the end of the file", async () => {
  const dir = await repo(
    "# Changelog\n\n### [1.0.0] note\n\n- not this\n\n## [1.0.0] - 2026-01-01"
  );
  const notes = await releaseNotes("1.0.0", dir);
  assert.doesNotMatch(notes, /not this|# Changelog/);
  assert.match(notes, /## Changes\n\n\n$/);
});

test("a heading-like line in a code block is not a heading", async () => {
  const dir = await repo(
    "## [1.0.0] - 2026-01-01\n\n```\n## not a heading\n### nor this\n```\n\n- after\n"
  );
  const notes = await releaseNotes("1.0.0", dir);
  assert.match(notes, /\n## not a heading\n### nor this\n/);
  assert.match(notes, /- after/);
});

test("~~~ fences and longer fences close only on a matching fence", async () => {
  const dir = await repo(
    "## [1.0.0] - 2026-01-01\n\n~~~\n## a\n~~~\n\n````\n```\n## b\n````\n\n- after\n"
  );
  assert.match(await releaseNotes("1.0.0", dir), /## b\n````\n\n- after/);
});

test("CRLF line ends work as LF", async () => {
  const dir = await repo("## [1.0.0] - 2026-01-01\r\n\r\n```\r\n## a\r\n```\r\n\r\n- after\r\n");
  assert.match(await releaseNotes("1.0.0", dir), /- after/);
});

test("keeps the indent of the first line", async () => {
  const dir = await repo("## [1.0.0] - 2026-01-01\n\n    indented code\n\n- after\n\n");
  assert.match(await releaseNotes("1.0.0", dir), /## Changes\n\n {4}indented code\n\n- after\n$/);
});
