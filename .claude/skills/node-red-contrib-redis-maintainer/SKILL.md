**`.claude/skills/node-red-contrib-redis-maintainer/SKILL.md`**

name: node-red-contrib-redis-maintainer
description: Maintain and extend the node-red-contrib-redis package. Use for bug fixes, small features, tests, editor/runtime consistency work, and documentation updates in this repository.

# Node-RED Redis Node maintainer skill

Use this skill when working on this repository's custom Node-RED nodes.

## Outcome

Produce the smallest safe change that preserves:

- Node-RED compatibility
- existing flow contracts
- runtime/editor alignment
- test coverage
- connection lifecycle correctness

## Required read order

Read these before making changes:

1. `AGENTS.md` (canonical guidance; `CLAUDE.md` imports it)
2. `docs/REFERENCE_MAP.md`
3. `docs/ARCHITECTURE.md`
4. `docs/NODE_GUIDE.md`
5. `docs/CHANGE_WORKFLOW.md`
6. `docs/TESTING.md`

Then read the source and test files for the exact node type you will touch.

## Source map

Core files:

- `package.json`
- `redis.js`
- `redis.html`

`node:test` specs (`ls test/*_spec.js` for the live list — do not rely on a hard-coded count):

- node behavior/lifecycle: `test/redis_in_spec.js`, `test/redis_out_spec.js`,
  `test/redis_command_spec.js`, `test/redis_status_spec.js`, `test/redis_status_slow_spec.js`,
  `test/redis_lua_spec.js`, `test/redis_connections_spec.js`, `test/redis_instance_spec.js`,
  `test/redis_credentials_spec.js` (secret merge from the `secrets` credential),
  `test/playwright/redis-editor.spec.js` (Lua editor and Library save/open)
- command families, all driving `redis-command` as table rows: `test/redis_command_matrix_spec.js`,
  `test/redis_command_matrix_server_spec.js` (key, stream, server, Redis 8.10/8.12 families;
  rows self-skip via `test/helpers/capability.js` when unsupported, including on Valkey),
  `test/redis_command_datalist_spec.js` (editor command list vs live `COMMAND LIST`),
  `test/ioredis_v6_characterization_spec.js` (pins the legacy, pre-v6 RESP2-equivalent reply
  shapes for `HRANDFIELD WITHVALUES`, `VSIM WITHSCORES`, `XREAD`, `XREADGROUP`, and the ten
  ioredis "sorted-set pair" commands sent in uppercase, verified against ioredis v6 + RESP3
  with the `CASE_SENSITIVE_TRANSFORM_COMMANDS` dispatch-set extension in `redis.js`)
- deployment topology: `test/redis_cluster_deployment_spec.js` and
  `test/redis_sentinel_deployment_spec.js` (each reused verbatim for the matching
  `valkey-*` deployment), `test/redis_unix_socket_deployment_spec.js` (the `single-unix`
  deployment, TCP disabled), `test/memorydb_deployment_spec.js`
- browser editor coverage: `test/playwright/redis-editor.spec.js` with helpers in
  `test/playwright/helpers/node-red-editor.js`

Supporting files:

- `test/helpers/capability.js`
- `test/helpers/cluster-prone.js`
- `test/helpers/deployment.js`
- `test/helpers/topology.js`
- `scripts/deployment-runner.js`
- `scripts/run-deployment-tests.js`
- `scripts/run-playwright-tests.js`
- `scripts/ensure-docker-ubuntu.sh`
- `test/deployments/playwright-editor/`
- `examples/*.json`

## Working rules

Do not use other branches as design input.

Prefer this workflow:

1. identify the affected node type and behavior
2. inspect matching tests first
3. write or adjust the narrowest failing test
4. implement the minimum code change
5. update help text if user-visible behavior changed
6. run targeted tests, then `npm test`

## Design constraints

Respect Node-RED patterns:

- config nodes are referenced by id and resolved with `RED.nodes.getNode`
- input handlers should preserve `msg`
- close handlers must release resources
- editor `defaults` names are part of compatibility

Respect ioredis constraints:

- pub/sub connections enter subscriber mode
- blocking commands can require dedicated connections
- reconnect and shutdown behavior matter
- Lua stored scripts (NOSCRIPT→EVAL) and Redis Functions (FUNCTION LOAD→FCALL) need
  reload/fallback handling; read-only variants are EVAL_RO/EVALSHA_RO/FCALL_RO

## Change heuristics

Good changes:

- narrow
- tested
- branch-specific
- easy to review
- low-risk for flows already deployed

Bad changes:

- broad refactors
- renaming public properties
- mixing unrelated cleanup with bug fixes
- changing runtime without editor/help/test updates
- changing connection ownership without deep review

## Common task recipes

### Fix a runtime bug

Read:

- matching node section in `docs/NODE_GUIDE.md`
- matching spec file
- relevant close/status logic in `redis.js`

Then:

- reproduce with a test
- change the smallest branch-specific code path
- verify status and shutdown behavior were not regressed

### Add a small feature

First decide whether it belongs in:

- `redis-in`
- `redis-out`
- `redis-command`
- `redis-lua-script`
- `redis-instance`

If the feature changes user configuration:

- update `redis.html`
- update help text
- add or update tests
- consider an example flow
- update the relevant docs and agent guidance in the same change

### Modify Lua/library behavior

Always read:

- `test/playwright/redis-editor.spec.js`

Be careful with:

- library type name
- file extension
- checkbox persistence
- the `mode` select / `readonly` flag / `fname` fields and their library round-trip
  (`mode` needs a get/set so Open Library re-applies field visibility)
- the cluster-aware `FUNCTION LOAD REPLACE` loader and the FCALL "function not found"
  reload-and-retry recovery in `RedisLua`
- DOM ids
- stored vs unstored runtime behavior

### Modify streams

Always read:

- `test/redis_command_matrix_server_spec.js` (stream rows)
- the stream sections in `test/redis_in_spec.js` and `test/redis_out_spec.js`

Be careful with:

- flat vs object payloads
- message ids
- group/consumer semantics
- blocking behavior
- cleanup of test keys

## Verification

Assume `npm test` owns Redis through Docker. It starts one deployment at a time,
runs the matching test subset, and tears the deployment down with volumes before
continuing. The raw `node --test` command is for targeted iteration only, when you have
already started a compatible Redis yourself.

Primary command:

```bash
npm test
```

Run a single spec while iterating:

```bash
npm run test:node -- test/redis_in_spec.js
```

## Environment boundary

Docker is expected to be available. `npm test` checks Docker and can install Docker Engine
on supported Ubuntu hosts using Docker's official apt repository flow; it can fall back to
`sudo -n docker` when direct Docker access has not refreshed after installation. Do not start another
Redis on the runner ports during the deployment matrix. MemoryDB tests are opt-in through
environment variables only; never commit MemoryDB endpoints or credentials. Full rules:
`docs/TESTING.md`.
