# Security Policy

## Supported Versions

Security fixes are for the 4.x line of `@pauldeng/node-red-contrib-redis`. Use the latest 4.x version. Older lines get no fixes.

## Report a Vulnerability

Report a security problem in private. Use the private vulnerability reporting of GitHub for this repository:

<https://github.com/pauldeng/node-red-contrib-redis/security/advisories/new>

Do not open a public issue for a suspected exposure of credentials. Do the same for a way to run code, an exposure of data, or a bypass of a check. Do not put a real Redis password or a real server address in a report.

## Scope

These parts of the package are in scope:

- **Credentials in `redis-config`:** The node stores a password in Node-RED credentials. A saved flow must not contain it. A log, a node status, and an error message must not show it.
- **The `/redis-config/test` admin route:** The route needs the `redis-config.write` permission. It returns a fixed diagnostic that has no password, no URI, and no server error text.
- **The client of `redis-instance`:** The node puts a live ioredis client in a context store. The client holds the merged Redis passwords. Any flow code that can read the context can use the client. The node rejects a `localfilesystem` context store, so Node-RED does not write the passwords to disk.

## Sensitive Data Rules

- Redis passwords stay in Node-RED credentials or in environment variables. Do not put them in a flow, an example, a test fixture, a log, or a report.
- Debug nodes show the whole message. A message that holds a secret value shows that value in the Debug sidebar and in the log. Do not leave such a Debug node in a production flow.
- Run Node-RED in production with `adminAuth` and HTTPS. Without `adminAuth`, every client that can reach the editor port can call the test route.
- Give the `redis-config.write` permission only to users that you trust with the stored credentials.
- If the Redis server is not on the same host, use TLS.
- Credentials for tests on a real server (for example AWS MemoryDB) come from environment variables only. Do not commit them.
