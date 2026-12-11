# Agent guide — @pauldeng/node-red-contrib-redis

This package gives Node-RED nodes for Redis and Valkey. It uses ioredis with RESP3 and legacy reply mapping. The module entry point is `redis.js`. The minimum versions are Node-RED 5 and Node.js 24 (see `package.json`).

`PLAN.md` and `DESIGN.md` in `docs/` are local files. Git ignores them. Follow the user instructions and the current authorization. A local task does not need a commit or a release.

Node type names, config field names, message fields, editor element ids, and saved-flow compatibility are public contracts. If the task does not need a change, or if no test covers it, do not change them.

## Commands

- `npm test` — full suite. It starts each Redis or Valkey deployment in Docker, one at a time.
- `npm run test:ci -- single-noauth` — one deployment, the CI tier
- `npm run test:node -- test/<spec>.js` — one spec against a Redis that you started yourself
- `npm run test:playwright` — editor tests
- `npm run check:async-style` — gate for rules A1 and A2
- `npx prettier --check .` — format check. lint-staged formats the staged files.
- `npm run check:docs` — links, `npm run` names and repo paths in the docs
- `npm run profile` — release profile check. It runs only on your machine.

## Rules

- **A1:** `async`/`await` with `try`/`catch` only. No `new Promise`, no `Promise.*` helper, no `.then`/`.catch`/`.finally`, no stored pending promise that you await later. Use an `events.on` iterator that you create before the trigger.
- **A2:** no sleep, fixed delay, or repeated checks. Wait for an event with an `AbortSignal` deadline.
- `scripts/check-async-style.js` enforces A1 and A2 in runtime, editor, tests, scripts, and workflows. [docs/TESTING.md](docs/TESTING.md) describes the narrow A2 timer exemption.
- Fix a bug test-first. Write a test that fails. Change the code. Run the test again.
- Test against a real Redis or Valkey. When a real server is available, do not use a fake server.
- Make the smallest safe change. Do not refactor only for style.
- When user-visible behavior changes, update the help text in `redis.html`, the related doc, and `CHANGELOG.md`.

## Caution areas (read the code and tests first)

- Connection sharing ids (`n.id` or `n.server`) and the `usedConn` reference count
- Close and `quit()` behavior, forced disconnect for nodes that use a blocking command
- `redis-in` loops that use a blocking command, and the batch drain option
- `xreadgroup` object and flat payload mapping
- Lua Script and Function recovery (`NOSCRIPT`, function reload)
- `redis-instance` context store rule
- Config option evaluation from typedInput, env, JSON, and JSONata
- Never recreate a `master` branch. See [docs/RELEASE.md](docs/RELEASE.md).

## Docs (read only what the task needs)

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — which file owns what, connection model, shutdown. Read before any runtime change.
- [docs/NODE_GUIDE.md](docs/NODE_GUIDE.md) — behavior of each node type. Read before you change one node.
- [docs/TESTING.md](docs/TESTING.md) — test tiers, deployments, spec layout, change checklist. Read before you add or run tests.
- [docs/RELEASE.md](docs/RELEASE.md) — branches, release steps, CI publish gate.
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — local Redis, Docker, and test failures.

For Node-RED node work, see https://github.com/pauldeng/skills/tree/main/developing-node-red-nodes.
