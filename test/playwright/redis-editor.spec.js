"use strict";

const fs = require("fs");
const path = require("path");
const { EventEmitter, on, once } = require("node:events");
const { test, expect } = require("playwright/test");
const {
  deploy,
  openEditor,
  openRedisConfig,
  runPingCheck,
  saveConfigDialog,
  setCodeEditorValue,
  setInputValue,
  waitForEditTray,
  setSelectValue,
  startNodeRed,
} = require("./helpers/node-red-editor");
const { COMMANDS } = require("../../resources/redis-editor.js");

// Raw V8 coverage of resources/redis-editor.js. check-editor-coverage.js reads these files.
const COVERAGE_DIR = path.join(__dirname, "../../test-results/editor-coverage");

function noauthOptions() {
  return JSON.parse(process.env.REDIS_PLAYWRIGHT_NOAUTH_OPTIONS || "{}");
}

function memoryDbConfigured() {
  return process.env.MEMORYDB_PLAYWRIGHT_ENABLED === "1";
}

function memoryDbOptionsEnvName() {
  return "NODE_RED_REDIS_PLAYWRIGHT_MEMORYDB_OPTIONS";
}

function setMemoryDbOptionsEnv() {
  process.env[memoryDbOptionsEnvName()] = JSON.stringify([
    {
      dnsLookupStrategy: "identity",
      host: process.env.MEMORYDB_ENDPOINT,
      port: Number(process.env.MEMORYDB_PORT || 6379),
      username: process.env.MEMORYDB_USERNAME,
      password: process.env.MEMORYDB_PASSWORD,
    },
  ]);
}

async function clickConnectionTest(page, tabSelector) {
  const row = page.locator(`${tabSelector} .redis-config-test-row`);
  await row.locator(".redis-config-test-button").click();
  await expect(row.locator(".redis-config-test-message")).toContainText("PING -> PONG", {
    timeout: 15000,
  });
}

async function useJsonSingleConnection(page) {
  await page.locator("#red-ui-tab-redis-config-tab-connection").click();
  await expect(page.locator("#redis-config-tab-connection")).toBeVisible();
  await setSelectValue(page, "#redis-config-mode", "single");
  await setInputValue(page, "#redis-config-single-host", "127.0.0.1");
  await setInputValue(page, "#redis-config-single-port", "6379");
  await setInputValue(page, "#redis-config-single-username", "");
  await setInputValue(page, "#redis-config-single-password", "");
  await setInputValue(page, "#redis-config-single-db", "");
  await page.locator("#redis-config-single-tls").setChecked(false);
  await clickConnectionTest(page, "#redis-config-tab-connection");
}

async function useEnvConnection(page, envName) {
  await page.locator("#red-ui-tab-redis-config-tab-options").click();
  await expect(page.locator("#redis-config-tab-options")).toBeVisible();
  await setSelectValue(page, "#redis-config-options-type", "env");
  await setInputValue(page, "#redis-config-options-raw", envName);
  await expect(page.locator("#redis-config-single-host")).toBeDisabled();
  await expect(page.locator("#redis-config-single-port")).toBeDisabled();
  await clickConnectionTest(page, "#redis-config-tab-options");
}

// The save browser selects its folder after the library list loads: wait for the selected row.
async function waitForLibrarySaveFolder(page) {
  await page
    .locator("#red-ui-library-dialog-save-browser .red-ui-treeList-label.selected")
    .waitFor({ state: "visible", timeout: 10_000 });
}

test.describe("Node-RED Redis editor", () => {
  let nodeRed;

  test.beforeEach(async ({ page }) => {
    await page.coverage.startJSCoverage({ resetOnNavigation: false });
  });

  test.afterEach(async ({ page }, testInfo) => {
    try {
      const entries = await page.coverage.stopJSCoverage();
      const editorEntries = entries.filter((entry) => entry.url.endsWith("/redis-editor.js"));
      fs.mkdirSync(COVERAGE_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(COVERAGE_DIR, `${testInfo.testId}.json`),
        JSON.stringify(editorEntries)
      );
    } finally {
      if (nodeRed) {
        await nodeRed.stop();
        nodeRed = null;
      }
    }
  });

  test("redis-config edits JSON, env auth, and env cluster connections in real Node-RED", async ({
    page,
  }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);

    await test.step("Connection tab JSON config reaches noauth standalone Redis", async () => {
      await openRedisConfig(page);
      await useJsonSingleConnection(page);
      await saveConfigDialog(page);
      await deploy(page);
      await runPingCheck(page);
    });

    await test.step("ConnString env config reaches auth standalone Redis", async () => {
      await openRedisConfig(page);
      await useEnvConnection(page, process.env.REDIS_PLAYWRIGHT_AUTH_ENV);
      await saveConfigDialog(page);
      await deploy(page);
      await runPingCheck(page);
    });

    await test.step("saved env config reopens on ConnString tab", async () => {
      await openRedisConfig(page);
      await expect(page.locator("#redis-config-tab-options")).toBeVisible();
      await expect(page.locator("#redis-config-options-type")).toHaveValue("env");
      await expect(page.locator("#redis-config-options-raw")).toHaveValue(
        process.env.REDIS_PLAYWRIGHT_AUTH_ENV
      );
    });

    await test.step("changing env name reaches auth Redis Cluster", async () => {
      await useEnvConnection(page, process.env.REDIS_PLAYWRIGHT_CLUSTER_ENV);
      await saveConfigDialog(page);
      await deploy(page);
      await runPingCheck(page);
    });
  });

  test("redis-config Test connection shows a fixed diagnostic and never a password", async ({
    page,
  }) => {
    const secret = "pw-secret-playwright-91c";
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    await openRedisConfig(page);

    const row = page.locator("#redis-config-tab-connection .redis-config-test-row");
    const message = row.locator(".redis-config-test-message");

    await test.step("success shows PONG and the event names", async () => {
      await useJsonSingleConnection(page);
      await expect(message).toHaveClass(/redis-config-success/);
      await expect(message).toHaveAttribute("title", /ready @\d+ms/);
    });

    await test.step("failure shows a fixed message without the password", async () => {
      await setInputValue(page, "#redis-config-single-port", "1");
      await setInputValue(page, "#redis-config-single-password", secret);
      await row.locator(".redis-config-test-button").click();
      await expect(message).toContainText("Connection refused", { timeout: 15000 });
      await expect(message).toHaveClass(/redis-config-error/);
      expect(await message.textContent()).not.toContain(secret);
      expect((await message.getAttribute("title")) || "").not.toContain(secret);
    });
  });

  test("redis-config stores credentials separately for TCP and Unix transports", async ({
    page,
  }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);

    await openRedisConfig(page);
    await page.locator("#red-ui-tab-redis-config-tab-connection").click();
    await setSelectValue(page, "#redis-config-mode", "single");
    await setInputValue(page, "#redis-config-single-host", "127.0.0.1");
    await setInputValue(page, "#redis-config-single-port", "6379");
    await setInputValue(page, "#redis-config-single-username", "default");
    await setInputValue(page, "#redis-config-single-password", "super-secret-pw");
    await saveConfigDialog(page);
    await deploy(page);

    // The persisted flow must not contain the password anywhere.
    const flowsText = await (await page.request.get(nodeRed.url + "flows")).text();
    expect(flowsText).not.toContain("super-secret-pw");

    // The text credential for the config node holds the secret.
    const cred = await (
      await page.request.get(nodeRed.url + "credentials/redis-config/redis-config-1")
    ).json();
    expect(JSON.stringify(cred)).toContain("super-secret-pw");

    // Reopen and confirm the password round-trips into the form.
    await openRedisConfig(page);
    await page.locator("#red-ui-tab-redis-config-tab-connection").click();
    await expect(page.locator("#redis-config-single-password")).toHaveValue("super-secret-pw");
    await setSelectValue(page, "#redis-config-single-transport", "unix");
    await setInputValue(page, "#redis-config-single-path", "/tmp/redis.sock");
    await saveConfigDialog(page);
    await deploy(page);

    const unixFlowsText = await (await page.request.get(nodeRed.url + "flows")).text();
    expect(unixFlowsText).not.toContain("super-secret-pw");
    expect(unixFlowsText).toContain("/tmp/redis.sock");

    await openRedisConfig(page);
    await expect(page.locator("#redis-config-single-transport")).toHaveValue("unix");
    await expect(page.locator("#redis-config-single-path")).toHaveValue("/tmp/redis.sock");
    await expect(page.locator("#redis-config-single-password")).toHaveValue("super-secret-pw");
    await saveConfigDialog(page);
  });

  test("redis-config requires a Unix socket path before testing or saving", async ({ page }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    await openRedisConfig(page);

    await setSelectValue(page, "#redis-config-single-transport", "unix");
    await expect(page.locator("#redis-config-single-path-message")).toHaveText(
      "A socket path is required"
    );
    await expect(page.locator("#node-config-dialog-ok")).toBeDisabled();

    const testRow = page.locator("#redis-config-tab-connection .redis-config-test-row");
    await testRow.locator(".redis-config-test-button").click();
    await expect(testRow.locator(".redis-config-test-message")).toHaveText(
      "A socket path is required"
    );

    // A relative path gets a recommendation, not an error. Done stays enabled.
    await setInputValue(page, "#redis-config-single-path", "redis.sock");
    await expect(page.locator("#redis-config-single-path-message")).toContainText(
      "An absolute path is recommended"
    );
    await expect(page.locator("#node-config-dialog-ok")).toBeEnabled();

    await setInputValue(page, "#redis-config-single-path", "/tmp/redis.sock");
    await expect(page.locator("#node-config-dialog-ok")).toBeEnabled();
    await saveConfigDialog(page);

    const options = JSON.parse(await page.evaluate(() => RED.nodes.node("redis-config-1").options));
    expect(options.path).toBe("/tmp/redis.sock");
    expect(options).not.toHaveProperty("host");
    expect(options).not.toHaveProperty("port");
    expect(options).not.toHaveProperty("family");
    expect(options).not.toHaveProperty("tls");
  });

  test("redis-config preserves TCP family across Unix transport toggles", async ({ page }) => {
    nodeRed = await startNodeRed({ host: "127.0.0.1", port: 6379, family: 4 });
    await openEditor(page, nodeRed.url);
    await openRedisConfig(page);

    let options = await page.evaluate(() =>
      JSON.parse(RED.nodes.node("redis-config-1").redisConfigOptionsEditor.getValue())
    );
    expect(options.family).toBe(4);

    await setSelectValue(page, "#redis-config-single-transport", "unix");
    await setInputValue(page, "#redis-config-single-path", "/tmp/redis.sock");
    options = await page.evaluate(() =>
      JSON.parse(RED.nodes.node("redis-config-1").redisConfigOptionsEditor.getValue())
    );
    expect(options).toEqual({ path: "/tmp/redis.sock" });

    await setSelectValue(page, "#redis-config-single-transport", "tcp");
    options = await page.evaluate(() =>
      JSON.parse(RED.nodes.node("redis-config-1").redisConfigOptionsEditor.getValue())
    );
    expect(options).toEqual({ host: "127.0.0.1", port: 6379, family: 4 });

    await saveConfigDialog(page);
    const savedOptions = await page.evaluate(() => RED.nodes.node("redis-config-1").options);
    expect(JSON.parse(savedOptions)).toEqual({ host: "127.0.0.1", port: 6379, family: 4 });
  });

  test("redis-config can target MemoryDB env options when configured", async ({ page }) => {
    test.skip(
      !memoryDbConfigured(),
      process.env.MEMORYDB_PLAYWRIGHT_SKIP_REASON || "MEMORYDB_* variables are not all set"
    );
    setMemoryDbOptionsEnv();

    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    await openRedisConfig(page);
    await useEnvConnection(page, memoryDbOptionsEnvName());
    await saveConfigDialog(page);
    await deploy(page);
    await runPingCheck(page);
  });

  test("redis-lua-script library save uses real lookup menu and checkbox metadata", async ({
    page,
  }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    await page.evaluate(() => {
      RED.nodes.import(
        [
          {
            id: "lua1",
            type: "redis-lua-script",
            z: "flow1",
            server: "redis-config-1",
            name: "",
            keyval: 0,
            func: "\nreturn nil",
            stored: false,
            block: false,
            wires: [[]],
            x: 250,
            y: 200,
          },
        ],
        { markChanged: true }
      );
      RED.view.redraw(true);
      RED.editor.edit(RED.nodes.node("lua1"));
    });
    await waitForEditTray(page);

    await page.waitForSelector("#node-input-func-editor", { state: "visible" });
    await expect(page.locator("#node-input-lua-lookup")).toBeVisible();
    await setInputValue(page, "#node-input-name", "stored block test");
    await setInputValue(page, "#node-input-keyval", "2");
    await page.locator("#node-input-stored").setChecked(true);
    await page.locator("#node-input-block").setChecked(true);
    await setCodeEditorValue(page, "node-input-func-editor", "return redis.call('PING')");

    await page.selectOption("#node-input-mode", "function");
    await expect(page.locator("#redis-lua-fname-row")).toBeVisible();
    await expect(page.locator("#redis-lua-stored-row")).toBeHidden();
    await setInputValue(page, "#node-input-fname", "demofn");
    await page.locator("#node-input-readonly").setChecked(true);

    await page.locator("#node-input-lua-lookup").click();
    await page.locator("#node-input-lua-menu-save-library").click();
    await expect(page.locator("#red-ui-library-dialog-save")).toBeVisible();
    await expect(page.locator("#red-ui-library-dialog-save-filename")).toHaveValue(
      "stored-block-test.lua"
    );
    await expect(page.locator("#red-ui-library-dialog-save-button")).toBeEnabled();
    await waitForLibrarySaveFolder(page);
    // The iterator exists before the click, so the save response cannot be missed (A1).
    const responses = on(page, "response", { signal: AbortSignal.timeout(10_000) });
    await page.locator("#red-ui-library-dialog-save-button").click();
    let saveResponse;
    for await (const [response] of responses) {
      if (
        response.request().method() === "POST" &&
        response.url().includes("/library/local/functions/")
      ) {
        saveResponse = response;
        break;
      }
    }
    expect(saveResponse.ok()).toBeTruthy();

    const savedFile = path.join(nodeRed.userDir, "lib", "functions", "stored-block-test.lua");
    expect(fs.existsSync(savedFile)).toBe(true);
    const saved = fs.readFileSync(savedFile, "utf8");
    expect(saved).toContain("// name: stored block test");
    expect(saved).toContain("// keyval: 2");
    expect(saved).toContain("// stored: true");
    expect(saved).toContain("// block: true");
    expect(saved).toContain("// mode: function");
    expect(saved).toContain("// readonly: true");
    expect(saved).toContain("// fname: demofn");
    expect(saved).toContain("return redis.call('PING')");

    // Library open: change every field, then load the saved entry back.
    await setInputValue(page, "#node-input-fname", "");
    await page.selectOption("#node-input-mode", "script");
    await setInputValue(page, "#node-input-name", "other");
    await setInputValue(page, "#node-input-keyval", "0");
    await page.locator("#node-input-stored").setChecked(false);
    await page.locator("#node-input-readonly").setChecked(false);
    await page.locator("#node-input-block").setChecked(false);
    await setCodeEditorValue(page, "node-input-func-editor", "return 1");

    await page.locator("#node-input-lua-lookup").click();
    await page.locator("#node-input-lua-menu-open-library").click();
    const browser = page.locator("#red-ui-library-dialog-load-browser");
    await expect(browser).toBeVisible();
    // The "lua" folder starts collapsed. Click it, then pick the saved file.
    await browser.getByText("lua", { exact: true }).click();
    const entry = browser.getByText("stored-block-test.lua");
    await entry.waitFor({ state: "visible" });
    await entry.click();
    await expect(page.locator("#red-ui-library-dialog-load-preview-text")).toContainText(
      "return redis.call('PING')"
    );
    await page.getByRole("button", { name: "Load", exact: true }).click();

    await expect(page.locator("#node-input-name")).toHaveValue("stored block test");
    await expect(page.locator("#node-input-keyval")).toHaveValue("2");
    await expect(page.locator("#node-input-mode")).toHaveValue("function");
    await expect(page.locator("#redis-lua-fname-row")).toBeVisible();
    await expect(page.locator("#node-input-fname")).toHaveValue("demofn");
    await expect(page.locator("#node-input-stored")).toBeChecked();
    await expect(page.locator("#node-input-readonly")).toBeChecked();
    await expect(page.locator("#node-input-block")).toBeChecked();
    const loaded = await page.evaluate(() => RED.editor.getEditStack().at(-1).editor.getValue());
    expect(loaded).toContain("return redis.call('PING')");

    // Done stores the loaded values on the node.
    await page.getByRole("button", { name: "Done", exact: true }).click();
    const node = await page.evaluate(() => {
      const { name, keyval, mode, fname, stored, readonly, block, func } = RED.nodes.node("lua1");
      return { name, keyval, mode, fname, stored, readonly, block, func };
    });
    expect(node).toMatchObject({
      name: "stored block test",
      keyval: "2",
      mode: "function",
      fname: "demofn",
      stored: true,
      readonly: true,
      block: true,
    });
    expect(node.func).toContain("return redis.call('PING')");
  });

  test("redis-lua-script fresh node gets a library template when switched to Function mode", async ({
    page,
  }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    // A freshly dropped node: all defaults, script-mode starter content.
    await page.evaluate(() => {
      RED.nodes.import(
        [
          {
            id: "lua-fresh",
            type: "redis-lua-script",
            z: "flow1",
            server: "redis-config-1",
            name: "",
            keyval: 0,
            func: "\nreturn nil",
            stored: false,
            block: false,
            mode: "script",
            readonly: false,
            fname: "",
            wires: [[]],
            x: 250,
            y: 200,
          },
        ],
        { markChanged: true }
      );
      RED.view.redraw(true);
      RED.editor.edit(RED.nodes.node("lua-fresh"));
    });
    await waitForEditTray(page);

    await page.waitForSelector("#node-input-func-editor", { state: "visible" });
    await page.selectOption("#node-input-mode", "function");

    // The pristine script template is replaced by a working library template
    // and the function name is pre-filled to match it.
    await expect(page.locator("#node-input-fname")).toHaveValue("myfunc");

    await page.getByRole("button", { name: "Done", exact: true }).click();
    const savedFunc = await page.evaluate(() => RED.nodes.node("lua-fresh").func);
    expect(savedFunc).toContain("#!lua name=");
    expect(savedFunc).toContain("redis.register_function");
  });

  test("redis-lua-script editor toggles function-mode fields with the mode select", async ({
    page,
  }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    await page.evaluate(() => {
      RED.nodes.import(
        [
          {
            id: "lua-fn",
            type: "redis-lua-script",
            z: "flow1",
            server: "redis-config-1",
            name: "",
            keyval: 1,
            func: "#!lua name=demolib\nredis.register_function('demofn', function(keys, args) return redis.call('GET', keys[1]) end)",
            stored: false,
            block: false,
            mode: "function",
            readonly: false,
            fname: "demofn",
            wires: [[]],
            x: 250,
            y: 200,
          },
        ],
        { markChanged: true }
      );
      RED.view.redraw(true);
      RED.editor.edit(RED.nodes.node("lua-fn"));
    });
    await waitForEditTray(page);

    await page.waitForSelector("#node-input-func-editor", { state: "visible" });

    // A saved Function-mode node opens with the function fields shown and the
    // stored checkbox hidden — oneditprepare applies visibility from saved state.
    await expect(page.locator("#node-input-mode")).toHaveValue("function");
    await expect(page.locator("#node-input-fname")).toHaveValue("demofn");
    await expect(page.locator("#redis-lua-fname-row")).toBeVisible();
    await expect(page.locator("#redis-lua-stored-row")).toBeHidden();
    await expect(page.locator("#redis-lua-editor-label")).toHaveText("Lua Library");

    // The function name is mandatory in Function mode.
    await setInputValue(page, "#node-input-fname", "");
    await expect(page.locator("#node-input-fname")).toHaveClass(/input-error/);
    await setInputValue(page, "#node-input-fname", "demofn");
    await expect(page.locator("#node-input-fname")).not.toHaveClass(/input-error/);

    // Switching to Script mode flips visibility (Stored shown, Function hidden)...
    await page.selectOption("#node-input-mode", "script");
    await expect(page.locator("#redis-lua-stored-row")).toBeVisible();
    await expect(page.locator("#redis-lua-fname-row")).toBeHidden();
    await expect(page.locator("#redis-lua-editor-label")).toHaveText("Lua Script");

    // ...and switching back to Function mode flips it again.
    await page.selectOption("#node-input-mode", "function");
    await expect(page.locator("#redis-lua-fname-row")).toBeVisible();
    await expect(page.locator("#redis-lua-stored-row")).toBeHidden();
  });

  test("redis-in editor toggles command-specific fields", async ({ page }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    await page.evaluate(() => {
      RED.nodes.import(
        [
          {
            id: "redis-in-1",
            type: "redis-in",
            z: "flow1",
            server: "redis-config-1",
            command: "blpop",
            name: "",
            topic: "queue",
            obj: false,
            timeout: 1,
            groupname: "",
            consumername: "",
            wires: [[]],
            x: 250,
            y: 260,
          },
        ],
        { markChanged: true }
      );
      RED.view.redraw(true);
      RED.editor.edit(RED.nodes.node("redis-in-1"));
    });
    await waitForEditTray(page);

    await page.waitForSelector("#node-input-command", { state: "visible" });
    // U6: the Topic placeholder and hint follow the Method.
    for (const [command, placeholder, hint] of [
      ["blpop", "List key", "One list key"],
      ["bzpopmin", "Sorted set key", "One sorted set key"],
      ["psubscribe", "Channel pattern", "news.*"],
      ["xreadgroup", "Stream key and start ID", "mystream:>"],
      ["blpop", "List key", "One list key"],
    ]) {
      await setSelectValue(page, "#node-input-command", command);
      await expect(page.locator("#node-input-topic")).toHaveAttribute("placeholder", placeholder);
      await expect(page.locator("#node-input-topic-hint")).toBeVisible();
      await expect(page.locator("#node-input-topic-hint")).toContainText(hint);
    }
    await expect(page.locator("#node-input-timeout-row")).toBeVisible();
    await expect(page.locator("#node-input-groupname-row")).toBeHidden();
    await expect(page.locator("#node-input-consumername-row")).toBeHidden();

    // Timeout: the runtime accepts a finite number of 0 or more, and blank means 0.
    await setInputValue(page, "#node-input-timeout", "-1");
    await expect(page.locator("#node-input-timeout")).toHaveClass(/input-error/);
    await setInputValue(page, "#node-input-timeout", "0");
    await expect(page.locator("#node-input-timeout")).not.toHaveClass(/input-error/);
    await setInputValue(page, "#node-input-timeout", "");
    await expect(page.locator("#node-input-timeout")).not.toHaveClass(/input-error/);
    await setInputValue(page, "#node-input-timeout", "${T}"); // kept, not cleared
    await expect(page.locator("#node-input-timeout")).not.toHaveClass(/input-error/);

    // Drain mode is for blocking pops only; the batch size only for the batch mode.
    await expect(page.locator("#node-input-drain-row")).toBeVisible();
    await expect(page.locator("#node-input-batchsize-row")).toBeHidden();
    await setSelectValue(page, "#node-input-drain", "batch");
    await expect(page.locator("#node-input-batchsize-row")).toBeVisible();
    // U7: the unit and the batch loss warning show with their fields.
    await expect(page.locator("label[for=node-input-timeout]")).toContainText("Timeout (s)");
    const timeoutHint = page.locator("#node-input-timeout-row .redis-field-hint");
    await expect(timeoutHint).toBeVisible();
    await expect(timeoutHint).toHaveText("0 waits with no limit.");
    const batchHint = page.locator("#node-input-batchsize-row .redis-field-hint");
    await expect(batchHint).toBeVisible();
    await expect(batchHint).toContainText("2 to 1000");
    await expect(batchHint).toContainText(
      "Items in a batch are lost if Node-RED stops before it sends them."
    );
    await setInputValue(page, "#node-input-batchsize", "1");
    await expect(page.locator("#node-input-batchsize")).toHaveClass(/input-error/);
    await setInputValue(page, "#node-input-batchsize", "");
    await expect(page.locator("#node-input-batchsize")).not.toHaveClass(/input-error/); // 100
    await setInputValue(page, "#node-input-batchsize", "${BATCH_SIZE}");
    await expect(page.locator("#node-input-batchsize")).not.toHaveClass(/input-error/);
    await expect(page.locator("#node-input-batchsize")).toHaveValue("${BATCH_SIZE}");
    await page.locator("#node-dialog-ok").click();
    await page.locator("#node-dialog-ok").waitFor({ state: "hidden" });
    await page.evaluate(() => RED.editor.edit(RED.nodes.node("redis-in-1")));
    await waitForEditTray(page);
    await page.waitForSelector("#node-input-command", { state: "visible" });
    await expect(page.locator("#node-input-drain")).toHaveValue("batch");
    await expect(page.locator("#node-input-batchsize")).toHaveValue("${BATCH_SIZE}"); // survives
    await expect(page.locator("#node-input-batchsize-row")).toBeVisible();
    await expect(page.locator("#node-input-timeout")).toHaveValue("${T}"); // survives open + OK

    await setSelectValue(page, "#node-input-command", "subscribe");
    // Only blocking pops reject a negative Timeout; the other commands ignore the field.
    expect(
      await page.evaluate(() =>
        RED.nodes.getType("redis-in").defaults.timeout.validate.call({ command: "subscribe" }, "-1")
      )
    ).toBe(true);
    await expect(page.locator("#node-input-drain-row")).toBeHidden();
    await expect(page.locator("#node-input-batchsize-row")).toBeHidden();
    await expect(page.locator("#node-input-timeout-row")).toBeHidden();
    await expect(page.locator("#node-input-groupname-row")).toBeHidden();
    await expect(page.locator("#node-input-consumername-row")).toBeHidden();

    await setSelectValue(page, "#node-input-command", "xreadgroup");
    await expect(page.locator("#node-input-timeout-row")).toBeHidden();
    await expect(page.locator("#node-input-drain-row")).toBeHidden();
    await expect(page.locator("#node-input-batchsize-row")).toBeHidden();
    await expect(page.locator("#node-input-groupname-row")).toBeVisible();
    await expect(page.locator("#node-input-consumername-row")).toBeVisible();
  });

  test("redis-command editor initializes JSON typedInput params", async ({ page }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    await page.evaluate(() => {
      RED.editor.edit(RED.nodes.node("redis-ping"));
    });
    await waitForEditTray(page);
    await page.waitForSelector("#node-input-params", { state: "attached" });

    await expect(page.locator("#node-input-paramsType")).toHaveValue("json");
    await expect(page.locator(".red-ui-typedInput-container")).toBeVisible();

    await page.evaluate(() => {
      $("#node-input-params").typedInput("value", '["hello"]');
      $("#node-input-params").trigger("change");
    });
    await page.locator("#node-dialog-ok").click();
    await page.locator("#node-dialog-ok").waitFor({ state: "hidden" });

    const saved = await page.evaluate(() => {
      const node = RED.nodes.node("redis-ping");
      return {
        params: node.params,
        paramsType: node.paramsType,
      };
    });
    expect(saved).toEqual({ params: '["hello"]', paramsType: "json" });
  });

  test("redis-command datalist shows exactly the audited command array", async ({ page }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    await page.evaluate(() => {
      RED.editor.edit(RED.nodes.node("redis-ping"));
    });
    await waitForEditTray(page);
    await page.waitForSelector("#node-input-command", { state: "visible" });

    const input = page.locator("#node-input-command");
    await expect(input).toHaveAttribute("type", "text");
    await expect(input).toHaveAttribute("list", "node-input-command-list");
    const rendered = await page.$$eval("#node-input-command-list option", (options) =>
      options.map((option) => option.getAttribute("value"))
    );
    expect(rendered.length).toBe(COMMANDS.length);
    expect(new Set(rendered)).toEqual(new Set(COMMANDS));
    await page.locator("#node-dialog-cancel").click();
  });

  test("help sidebar renders the Markdown help of each node type", async ({ page }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    for (const type of [
      "redis-config",
      "redis-in",
      "redis-out",
      "redis-command",
      "redis-lua-script",
      "redis-instance",
    ]) {
      await page.evaluate((nodeType) => RED.sidebar.help.show(nodeType), type);
      const help = page.locator(".red-ui-help > .red-ui-help");
      await expect(help.locator("h3", { hasText: "Details" }).first()).toBeVisible();
      await expect(help.locator("h3", { hasText: "References" }).first()).toBeVisible();
      const text = await help.innerText();
      expect(text, type).not.toMatch(/^\s*#{2,}\s/m);
      expect(text, type).not.toContain("**");
      expect(text, type).not.toContain("```");
      // Node-RED turns each ": name (type) : text" line into a dt/dd pair, only if the line
      // starts in column 0 and its text has no colon. Anything else shows as raw text.
      const expected = await page.evaluate((nodeType) => {
        const source = document.querySelector(`script[data-help-name="${nodeType}"]`).innerHTML;
        return source.split("\n").filter((line) => /^\s*: /.test(line)).length;
      }, type);
      expect(expected, type).toBeGreaterThan(0);
      await expect(help.locator("dl.message-properties dt"), type).toHaveCount(expected);
      await expect(help.locator("dl.message-properties dd"), type).toHaveCount(expected);
      const emptyOrRaw = await help.evaluate((root) => ({
        empty: [...root.querySelectorAll("dl.message-properties dd")].filter(
          (dd) => !dd.textContent.trim()
        ).length,
        raw: [...root.querySelectorAll("p, li, dd")].filter((el) => /^\s*: /.test(el.textContent))
          .length,
      }));
      expect(emptyOrRaw, type).toEqual({ empty: 0, raw: 0 });
    }
  });

  test("redis-instance example stores the client in global context", async ({ page }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    const example = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../../examples/redis-instance.json"), "utf8")
    );
    for (const node of example) {
      if (node.type === "redis-config") {
        node.options = JSON.stringify(noauthOptions());
      }
    }
    await page.evaluate((flow) => {
      RED.nodes.import(flow, { markChanged: true });
      RED.view.redraw(true);
    }, example);
    await deploy(page);
    // Subscribe to the Debug feed over /comms first, then inject, then read events (10 s deadline).
    const ws = new WebSocket(new URL("comms", nodeRed.url).toString().replace(/^http/, "ws"));
    try {
      await once(ws, "open", { signal: AbortSignal.timeout(10_000) });
      ws.send(JSON.stringify({ subscribe: "debug" }));
      const messages = on(ws, "message", { signal: AbortSignal.timeout(10_000) });
      const response = await fetch(new URL("inject/redis_instance_inject", nodeRed.url), {
        method: "POST",
      });
      expect(response.ok).toBeTruthy();
      let payload = null;
      for await (const [event] of messages) {
        const parsed = JSON.parse(event.data);
        const frames = Array.isArray(parsed) ? parsed : [parsed];
        const frame = frames.find(
          (item) => item.topic === "debug" && item.data && item.data.id === "redis_instance_debug"
        );
        if (frame) {
          payload = String(frame.data.msg);
          break;
        }
      }
      expect(payload).toContain("hello");
    } finally {
      ws.close();
    }
  });

  test("redis-config opens JSON on the Connection tab and keeps JSON out of the env box", async ({
    page,
  }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    await openRedisConfig(page);
    await expect(page.locator("#redis-config-tab-connection")).toBeVisible();
    await expect(page.locator("#redis-config-options-type")).toHaveValue("json");
    await expect(page.locator("#redis-config-single-password")).toHaveAttribute(
      "autocomplete",
      "new-password"
    );
    await page.locator("#red-ui-tab-redis-config-tab-options").click();
    await setSelectValue(page, "#redis-config-options-type", "env");
    await expect(page.locator("#redis-config-options-raw")).toHaveValue("");
    await page.locator("#node-config-dialog-cancel").click();
    await page.locator("#node-config-dialog-edit-form").waitFor({ state: "hidden" });
  });

  test("redis-config keeps cluster, AWS, and sentinel secrets out of options", async ({ page }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);

    async function saved() {
      await saveConfigDialog(page);
      return page.evaluate(() => {
        const node = RED.nodes.node("redis-config-1");
        return {
          options: JSON.parse(node.options),
          secrets: JSON.parse(node.credentials.secrets || "{}"),
        };
      });
    }

    await test.step("Cluster nodes split the password per node and merge it on reopen", async () => {
      await openRedisConfig(page);
      await setSelectValue(page, "#redis-config-mode", "cluster");
      const row = page.locator("#redis-config-cluster-nodes .redis-config-node-password").first();
      await expect(row).toHaveAttribute("autocomplete", "new-password");
      await setInputValue(page, "#redis-config-cluster-nodes .redis-config-node-host", "10.0.0.1");
      await setInputValue(page, "#redis-config-cluster-nodes .redis-config-node-port", "7000");
      await setInputValue(page, "#redis-config-cluster-nodes .redis-config-node-password", "pw1");
      const result = await saved();
      expect(result.options).toEqual([{ host: "10.0.0.1", port: 7000 }]);
      expect(result.secrets).toEqual({ nodes: ["pw1"] });

      await openRedisConfig(page);
      await expect(page.locator("#redis-config-mode")).toHaveValue("cluster");
      await expect(row).toHaveValue("pw1");
      await page.locator("#node-config-dialog-cancel").click();
      await page.locator("#node-config-dialog-edit-form").waitFor({ state: "hidden" });
    });

    await test.step("AWS endpoint accepts a bracketed IPv6 host with a port", async () => {
      await openRedisConfig(page);
      await setSelectValue(page, "#redis-config-cluster-provider", "aws");
      await setInputValue(page, "#redis-config-aws-endpoint", "[::1]:6380");
      await setInputValue(page, "#redis-config-cluster-password", "aws");
      const result = await saved();
      expect(result.options).toEqual([{ host: "::1", port: 6380, dnsLookupStrategy: "identity" }]);
      expect(result.secrets).toEqual({ nodes: ["aws"] });

      await openRedisConfig(page);
      // "::1" is not an AWS host name, so the editor shows the node on the manual list.
      await expect(page.locator("#redis-config-cluster-provider")).toHaveValue("cluster");
      await expect(page.locator("#redis-config-cluster-nodes .redis-config-node-host")).toHaveValue(
        "::1"
      );
      await page.locator("#node-config-dialog-cancel").click();
      await page.locator("#node-config-dialog-edit-form").waitFor({ state: "hidden" });
    });

    await test.step("Sentinel splits the sentinel password", async () => {
      await openRedisConfig(page);
      await setSelectValue(page, "#redis-config-mode", "sentinel");
      await setInputValue(page, "#redis-config-sentinel-password", "sp");
      const result = await saved();
      expect(result.options.sentinels.length).toBe(1);
      expect(result.options.sentinelPassword).toBeUndefined();
      expect(result.secrets.sentinelPassword).toBe("sp");
    });
  });

  // R4: the Sentinel form patches the saved options. It writes only the key of a field that
  // the user edits, and keeps every other key.
  test("redis-config Sentinel form keeps saved options it does not show", async ({ page }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);

    const fixture = {
      name: "prod-master",
      role: "slave",
      sentinels: [
        { host: "10.0.0.1", port: 26379, family: 6 },
        { host: "10.0.0.2", port: 26380, family: 4, password: "row-pw" },
        { port: 26381 },
      ],
      username: "data-user",
      tls: { servername: "data.example" },
      sentinelUsername: "s-user",
      sentinelTLS: { servername: "s.example" },
      enableTLSForSentinelMode: true,
      db: 2,
      connectTimeout: 5000,
    };
    const secrets = { password: "data-pw", sentinelPassword: "s-pw" };
    // The editor deletes an endpoint password: ioredis does not read it.
    const kept = () => {
      const copy = structuredClone(fixture);
      delete copy.sentinels[1].password;
      return copy;
    };

    async function load(options, credentials) {
      await page.evaluate(
        ({ options, credentials }) => {
          const node = RED.nodes.node("redis-config-1");
          node.options = JSON.stringify(options);
          node.optionsType = "json";
          node.cluster = false;
          node.credentials = { secrets: credentials ? JSON.stringify(credentials) : "" };
        },
        { options, credentials }
      );
      await openRedisConfig(page);
    }

    // Clicks Test (the route is stubbed) and returns the options that the request sends.
    async function testPayload() {
      const requests = on(page, "request", { signal: AbortSignal.timeout(10_000) });
      await page.locator("#redis-config-tab-connection .redis-config-test-button").click();
      for await (const [request] of requests) {
        if (request.url().endsWith("/redis-config/test")) {
          return JSON.parse(request.postDataJSON().options);
        }
      }
    }

    async function saved() {
      await saveConfigDialog(page);
      return page.evaluate(() => {
        const node = RED.nodes.node("redis-config-1");
        return {
          options: JSON.parse(node.options),
          secrets: JSON.parse(node.credentials.secrets || "{}"),
        };
      });
    }

    await page.route("**/redis-config/test", (route) =>
      route.fulfill({ json: { success: true, message: "ok", durationMs: 1, events: [] } })
    );

    await test.step("open, Test, and save with no edit keep every key", async () => {
      await load(fixture, secrets);
      await expect(page.locator("#redis-config-mode")).toHaveValue("sentinel");
      expect(await testPayload()).toEqual({ ...kept(), ...secrets });
      expect(await saved()).toEqual({ options: kept(), secrets });
    });

    await test.step("an edit of row 2 host changes only that key", async () => {
      await load(fixture, secrets);
      await setInputValue(
        page,
        "#redis-config-sentinel-nodes li:nth-child(2) .redis-config-node-host",
        "10.0.0.9"
      );
      const expected = kept();
      expected.sentinels[1].host = "10.0.0.9";
      expect(await testPayload()).toEqual({ ...expected, ...secrets });
      expect(await saved()).toEqual({ options: expected, secrets });
    });

    await test.step("removing row 1 and Done at once keep the other rows", async () => {
      await load(fixture, secrets);
      await page
        .locator("#redis-config-sentinel-nodes li:nth-child(1) .red-ui-editableList-item-remove")
        .click();
      const expected = kept();
      expected.sentinels.shift();
      expect(await saved()).toEqual({ options: expected, secrets });
    });

    await test.step("removing a Cluster row does not move its options to another row", async () => {
      await load(
        [
          { host: "10.0.0.1", port: 7000, dnsLookupStrategy: "identity" },
          { host: "10.0.0.2", port: 7001, keepAlive: 1000 },
        ],
        null
      );
      await page
        .locator("#redis-config-cluster-nodes li:nth-child(1) .red-ui-editableList-item-remove")
        .click();
      expect((await saved()).options).toEqual([{ host: "10.0.0.2", port: 7001, keepAlive: 1000 }]);
    });

    await test.step("unticking Sentinel TLS deletes only sentinelTLS", async () => {
      await load(fixture, secrets);
      await page.locator("#redis-config-sentinel-tls").setChecked(false);
      const expected = kept();
      delete expected.sentinelTLS;
      expect(await testPayload()).toEqual({ ...expected, ...secrets });
      expect(await saved()).toEqual({ options: expected, secrets });
    });

    await test.step("switching to Single removes every Sentinel key", async () => {
      await load(fixture, secrets);
      await setSelectValue(page, "#redis-config-mode", "single");
      const result = await saved();
      for (const key of [
        "sentinels",
        "name",
        "role",
        "sentinelUsername",
        "sentinelPassword",
        "sentinelTLS",
        "enableTLSForSentinelMode",
      ]) {
        expect(result.options, key).not.toHaveProperty(key);
      }
      expect(result.secrets).not.toHaveProperty("sentinelPassword");
    });

    await test.step("the Role select writes role, and Master removes it", async () => {
      for (const [value, role] of [
        ["slave-master", "slave-master"],
        ["slave", "slave"],
        ["master", undefined],
      ]) {
        // Replica values start with no role key, so they must write it. Master starts with
        // "slave", so it must remove it.
        const start = kept();
        if (role) {
          delete start.role;
        }
        await load(start, secrets);
        await setSelectValue(page, "#redis-config-sentinel-role", value);
        const expected = structuredClone(start);
        if (role) {
          expected.role = role;
        } else {
          delete expected.role;
        }
        expect(await saved()).toEqual({ options: expected, secrets });
        await openRedisConfig(page);
        await expect(page.locator("#redis-config-sentinel-role")).toHaveValue(value);
        await page.locator("#node-config-dialog-cancel").click();
        await page.locator("#node-config-dialog-edit-form").waitFor({ state: "hidden" });
      }
    });

    await test.step("a JSON edit of role updates the Role select", async () => {
      await load(fixture, secrets);
      await expect(page.locator("#redis-config-sentinel-role")).toHaveValue("slave");
      await page.evaluate(() => {
        const node = RED.nodes.node("redis-config-1");
        const options = JSON.parse(node.redisConfigOptionsEditor.getValue());
        options.role = "slave-master";
        node.redisConfigOptionsEditor.setValue(JSON.stringify(options), -1);
      });
      // The form reads the JSON when the JSON editor loses the focus.
      await page.locator("#red-ui-tab-redis-config-tab-options").click();
      await page.locator("#redis-config-options-editor").click();
      await page.locator("#node-config-input-name").click();
      await page.locator("#red-ui-tab-redis-config-tab-connection").click();
      await expect(page.locator("#redis-config-sentinel-role")).toHaveValue("slave-master");
      await page.locator("#node-config-dialog-cancel").click();
      await page.locator("#node-config-dialog-edit-form").waitFor({ state: "hidden" });
    });

    await test.step("Sentinel to Single and back starts from the Sentinel defaults", async () => {
      await load(fixture, secrets);
      await setSelectValue(page, "#redis-config-mode", "single");
      await setSelectValue(page, "#redis-config-mode", "sentinel");
      await expect(page.locator("#redis-config-sentinel-role")).toHaveValue("master");
      const result = await saved();
      expect(result.options).not.toHaveProperty("role");
      expect(result.options.name).toBe("mymaster");
      expect(result.options.sentinels).toEqual([{ host: "127.0.0.1", port: 26379 }]);
      expect(result.options).not.toHaveProperty("sentinelUsername");
      expect(result.options).not.toHaveProperty("sentinelTLS");
      expect(result.secrets).not.toHaveProperty("sentinelPassword");
    });

    await test.step("Done after a JSON edit keeps an endpoint password out of the flow", async () => {
      await load(fixture, null);
      await page.evaluate(() =>
        RED.nodes
          .node("redis-config-1")
          .redisConfigOptionsEditor.setValue(
            JSON.stringify({ name: "m", sentinels: [{ host: "h", port: 1, password: "x" }] }),
            -1
          )
      );
      expect((await saved()).options).toEqual({ name: "m", sentinels: [{ host: "h", port: 1 }] });
    });

    await test.step("a JSON edit from Sentinel to Single keeps the Sentinel password out", async () => {
      await load(fixture, secrets);
      await page.evaluate(() =>
        RED.nodes
          .node("redis-config-1")
          .redisConfigOptionsEditor.setValue(
            JSON.stringify({ host: "h", port: 1, password: "p", sentinelPassword: "s-pw" }),
            -1
          )
      );
      expect(await saved()).toEqual({
        options: { host: "h", port: 1 },
        secrets: { password: "p" },
      });
    });

    await test.step("a Single config keeps its other keys after open and Done", async () => {
      await load({ host: "h", port: 1, name: "n", role: "slave" }, null);
      expect((await saved()).options).toEqual({ host: "h", port: 1, name: "n", role: "slave" });
    });

    await test.step("a saved empty Sentinel list stays empty after open and Done", async () => {
      await load({ name: "m", sentinels: [] }, null);
      expect((await saved()).options).toEqual({ name: "m", sentinels: [] });
    });

    await test.step("switching from Single into Sentinel does not carry the password", async () => {
      await load({ host: "127.0.0.1", port: 6379 }, { password: "single-pw" });
      await setSelectValue(page, "#redis-config-mode", "sentinel");
      await expect(page.locator("#redis-config-sentinel-master")).toHaveValue("mymaster");
      const payload = await testPayload();
      expect(payload).not.toHaveProperty("password");
      expect(payload).not.toHaveProperty("host");
      expect(payload).not.toHaveProperty("port");
      expect(payload.name).toBe("mymaster");
      expect(payload.sentinels).toEqual([{ host: "127.0.0.1", port: 26379 }]);
      const result = await saved();
      expect(result.options).not.toHaveProperty("password");
      expect(result.secrets).toEqual({});
    });

    await test.step("Test with malformed or empty JSON shows an error and sends nothing", async () => {
      let sent = 0;
      page.on("request", (request) => {
        if (request.url().endsWith("/redis-config/test")) {
          sent += 1;
        }
      });
      for (const text of ["{ not json", ""]) {
        await load(fixture, secrets);
        await page.evaluate(
          (value) => RED.nodes.node("redis-config-1").redisConfigOptionsEditor.setValue(value, -1),
          text
        );
        await page.locator("#redis-config-tab-connection .redis-config-test-button").click();
        await expect(
          page.locator("#redis-config-tab-connection .redis-config-test-message")
        ).toContainText("Invalid JSON");
        await page.locator("#node-config-dialog-cancel").click();
        await page.locator("#node-config-dialog-edit-form").waitFor({ state: "hidden" });
      }
      expect(sent).toBe(0);
    });
  });

  // 4.1.1: Single and Cluster saves keep the saved TLS object, the JSON decides the
  // cluster flag, and Done is disabled while the JSON is invalid.
  test("redis-config keeps saved TLS, sets the cluster flag from JSON, blocks invalid JSON", async ({
    page,
  }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);

    async function load(options, cluster) {
      await page.evaluate(
        ({ options, cluster }) => {
          const node = RED.nodes.node("redis-config-1");
          node.options = JSON.stringify(options);
          node.optionsType = "json";
          node.cluster = cluster;
          node.credentials = { secrets: "" };
        },
        { options, cluster }
      );
      await openRedisConfig(page);
    }

    async function saved() {
      await saveConfigDialog(page);
      return page.evaluate(() => {
        const node = RED.nodes.node("redis-config-1");
        return { options: node.options, cluster: node.cluster };
      });
    }

    function setJson(text) {
      return page.evaluate(
        (value) => RED.nodes.node("redis-config-1").redisConfigOptionsEditor.setValue(value, -1),
        text
      );
    }

    // Focus the visible options editor, then click Name: the editor blur syncs the form.
    async function blurJson() {
      await page.locator("#red-ui-tab-redis-config-tab-options").click();
      await expect(page.locator("#redis-config-tab-options")).toBeVisible();
      await page.evaluate(() => RED.nodes.node("redis-config-1").redisConfigOptionsEditor.focus());
      await page.locator("#red-ui-tab-redis-config-tab-connection").click();
      await page.locator("#node-config-input-name").click();
    }

    const tls = { ca: "CERT", servername: "test" };

    await test.step("a Single save keeps the saved TLS object", async () => {
      await load({ host: "10.0.0.1", port: 6380, tls }, false);
      expect(JSON.parse((await saved()).options).tls).toEqual(tls);
      await load({ host: "10.0.0.1", port: 6380, tls }, false);
      await setInputValue(page, "#redis-config-single-host", "10.0.0.2");
      expect(JSON.parse((await saved()).options)).toEqual({ host: "10.0.0.2", port: 6380, tls });
    });

    await test.step("a Cluster save keeps the saved TLS object of each row", async () => {
      const nodes = [
        { host: "10.0.0.1", port: 7000, tls },
        { host: "10.0.0.2", port: 7001, tls: { servername: "other" } },
      ];
      await load(nodes, true);
      expect(JSON.parse((await saved()).options)).toEqual(nodes);
    });

    await test.step("an AWS save keeps the saved TLS object", async () => {
      const aws = [
        {
          host: "clustercfg.x.memorydb.ap-southeast-2.amazonaws.com",
          port: 6379,
          tls,
          dnsLookupStrategy: "identity",
        },
      ];
      await load(aws, true);
      await expect(page.locator("#redis-config-cluster-provider")).toHaveValue("aws");
      expect(JSON.parse((await saved()).options)).toEqual(aws);
    });

    await test.step("a saved object with a stale Cluster flag opens as Single", async () => {
      await load({ host: "10.0.0.5", port: 6379 }, true);
      await expect(page.locator("#redis-config-mode")).toHaveValue("single");
      const result = await saved();
      expect(JSON.parse(result.options)).toEqual({ host: "10.0.0.5", port: 6379 });
      expect(result.cluster).toBe(false);
    });

    await test.step("JSON that changes a Cluster array to an object saves cluster false", async () => {
      await load([{ host: "10.0.0.1", port: 7000 }], true);
      await setJson('{"host":"10.0.0.3","port":6379}');
      await blurJson();
      await expect(page.locator("#redis-config-mode")).toHaveValue("single");
      const result = await saved();
      expect(JSON.parse(result.options)).toEqual({ host: "10.0.0.3", port: 6379 });
      expect(result.cluster).toBe(false);
    });

    await test.step("invalid JSON disables Done until it is corrected", async () => {
      await load({ host: "10.0.0.1", port: 6379 }, false);
      const done = page.locator("#node-config-dialog-ok");
      await setJson('{"host":');
      await expect(done).toBeDisabled();
      // A blur syncs the form from the last valid JSON: Done must stay disabled.
      await blurJson();
      await expect(done).toBeDisabled();
      await expect(done).toHaveAttribute("title", "Invalid JSON on the ConnString tab");
      // The keyboard shortcut for Done does not save either.
      await page.evaluate(() => RED.actions.invoke("core:confirm-edit-tray"));
      await expect(page.locator("#node-config-dialog-edit-form")).toBeVisible();
      await expect(page.locator("#redis-config-options-editor-message")).toContainText(
        "Invalid JSON"
      );
      await setJson('{"host":"10.0.0.4","port":6379}');
      await expect(done).toBeEnabled();
      await expect(done).not.toHaveAttribute("title");
      expect(JSON.parse((await saved()).options)).toEqual({ host: "10.0.0.4", port: 6379 });
    });
  });

  // U1: a change in the dialog clears the Test result, and the reply of an older Test
  // request does not show.
  test("redis-config clears a stale Test result", async ({ page }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    const gate = new EventEmitter();
    let hold = false;
    await page.route("**/redis-config/test", async (route) => {
      if (hold) {
        await once(gate, "release", { signal: AbortSignal.timeout(10_000) });
      }
      await route.fulfill({ json: { success: true, message: "ok", durationMs: 1, events: [] } });
    });
    const message = page.locator("#redis-config-tab-connection .redis-config-test-message");
    const button = page.locator("#redis-config-tab-connection .redis-config-test-button");
    await openRedisConfig(page);

    await button.click();
    await expect(message).toContainText("ok");
    await setInputValue(page, "#redis-config-single-port", "6380");
    await expect(message).toHaveText("");

    hold = true;
    const requests = on(page, "request", { signal: AbortSignal.timeout(10_000) });
    await button.click();
    for await (const [request] of requests) {
      if (request.url().endsWith("/redis-config/test")) {
        break;
      }
    }
    await expect(message).toHaveText("Testing...");
    await setInputValue(page, "#redis-config-single-port", "6381");
    await expect(message).toHaveText("");
    // jQuery fires ajaxComplete after the success handler of the reply has run.
    await page.evaluate(() => {
      $(document).on("ajaxComplete.redisTest", (_event, _xhr, settings) => {
        if (settings.url === "redis-config/test") {
          $(document).off("ajaxComplete.redisTest");
          console.log("redis-test-reply-handled");
        }
      });
    });
    const logs = on(page, "console", { signal: AbortSignal.timeout(10_000) });
    gate.emit("release");
    for await (const [entry] of logs) {
      if (entry.text() === "redis-test-reply-handled") {
        break;
      }
    }
    await expect(message).toHaveText("");
    await page.locator("#node-config-dialog-cancel").click();
    await page.locator("#node-config-dialog-edit-form").waitFor({ state: "hidden" });
  });

  test("redis-command default command is uppercase SET and the field is required", async ({
    page,
  }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    // A new node takes its command from the type defaults.
    await page.evaluate(() => {
      const defaultCommand = RED.nodes.getType("redis-command").defaults.command.value;
      RED.nodes.import(
        [
          {
            id: "cmd-fresh",
            type: "redis-command",
            z: "flow1",
            server: "redis-config-1",
            command: defaultCommand,
            params: "[]",
            paramsType: "json",
            wires: [[]],
            x: 250,
            y: 260,
          },
        ],
        { markChanged: true }
      );
      RED.view.redraw(true);
      RED.editor.edit(RED.nodes.node("cmd-fresh"));
    });
    await waitForEditTray(page);
    await page.waitForSelector("#node-input-command", { state: "visible" });
    await expect(page.locator("#node-input-command")).toHaveValue("SET");
    await setInputValue(page, "#node-input-command", "");
    await expect(page.locator("#node-input-command")).toHaveClass(/input-error/);
    await page.locator("#node-dialog-cancel").click();
  });

  test("redis-command editor accepts and persists an arbitrary command not in the suggestion list", async ({
    page,
  }) => {
    nodeRed = await startNodeRed(noauthOptions());
    await openEditor(page, nodeRed.url);
    await page.evaluate(() => {
      RED.editor.edit(RED.nodes.node("redis-ping"));
    });
    await waitForEditTray(page);
    await page.waitForSelector("#node-input-command", { state: "visible" });

    // The command field is a free-text input backed by a <datalist> of suggestions,
    // not a closed <select> — an arbitrary module command must still be accepted.
    await setInputValue(page, "#node-input-command", "MYMODULE.CALL");
    await page.locator("#node-dialog-ok").click();
    await page.locator("#node-dialog-ok").waitFor({ state: "hidden" });

    const savedCommand = await page.evaluate(() => RED.nodes.node("redis-ping").command);
    expect(savedCommand).toBe("MYMODULE.CALL");

    // Reopen and confirm it round-trips through the editor unchanged.
    await page.evaluate(() => {
      RED.editor.edit(RED.nodes.node("redis-ping"));
    });
    await waitForEditTray(page);
    await page.waitForSelector("#node-input-command", { state: "visible" });
    await expect(page.locator("#node-input-command")).toHaveValue("MYMODULE.CALL");
    await page.locator("#node-dialog-cancel").click();
  });
});
