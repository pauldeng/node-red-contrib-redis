"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { expect } = require("playwright/test");
const { startNodeRed: startHarness } = require("../../helpers/node-red");

function baseFlow(options) {
  return [
    {
      id: "flow1",
      type: "tab",
      label: "Playwright",
      disabled: false,
      info: "",
      env: [],
    },
    {
      id: "redis-config-1",
      type: "redis-config",
      name: "Playwright Redis",
      options: JSON.stringify(options, null, 2),
      cluster: false,
      optionsType: "json",
    },
    {
      id: "inject-ping",
      type: "inject",
      z: "flow1",
      name: "ping",
      props: [],
      repeat: "",
      crontab: "",
      once: false,
      onceDelay: 0.1,
      topic: "",
      wires: [["redis-ping"]],
      x: 150,
      y: 100,
    },
    {
      id: "redis-ping",
      type: "redis-command",
      z: "flow1",
      server: "redis-config-1",
      command: "PING",
      name: "PING",
      topic: "",
      params: "[]",
      paramsType: "json",
      block: false,
      wires: [["debug-pong"]],
      x: 350,
      y: 100,
    },
    {
      id: "debug-pong",
      type: "debug",
      z: "flow1",
      name: "pong",
      active: true,
      tosidebar: true,
      console: false,
      tostatus: false,
      complete: "payload",
      targetType: "msg",
      statusVal: "",
      statusType: "auto",
      wires: [],
      x: 560,
      y: 100,
    },
  ];
}

// Harness of each started Node-RED by origin, so deploy(page) can wait for the runtime's own
// deploy notification (a /comms event) instead of reading the editor's state in a loop.
const harnesses = new Map();

// Starts a Node-RED through the shared harness (test/helpers/node-red.js) and deploys the base
// flow. `url` ends with a slash. The harness's own deadlines and SIGTERM stop replace the old
// port polling and kill timers.
async function startNodeRed(initialOptions) {
  const nr = await startHarness({
    settings: {
      credentialSecret: "playwright-secret",
      editorTheme: { tours: false, projects: { enabled: false }, palette: { editable: false } },
    },
  });
  try {
    await fs.mkdir(path.join(nr.userDir, "lib", "functions"), { recursive: true });
    await nr.deploy(baseFlow(initialOptions));
  } catch (err) {
    try {
      await nr.stop();
    } catch {
      // the startup error is the one to report
    }
    throw err;
  }
  harnesses.set(nr.base, nr);
  return {
    url: `${nr.base}/`,
    userDir: nr.userDir,
    stop: async () => {
      harnesses.delete(nr.base);
      await nr.stop();
    },
  };
}

async function openEditor(page, url) {
  await page.goto(url);
  // The workspace tab of the flow exists once the editor has loaded and imported the flows.
  await page.locator("#red-ui-tab-flow1").waitFor();
  await page.waitForSelector("#red-ui-header-button-deploy", { state: "visible" });
  const loaded = await page.evaluate(
    () => !!(window.RED && RED.editor && RED.comms && RED.nodes.node("redis-ping"))
  );
  if (!loaded) {
    throw new Error("the editor loaded without the test flow");
  }
}

async function openRedisConfig(page) {
  await page.evaluate(() => {
    RED.editor.editConfig("", "redis-config", "redis-config-1");
  });
  await page.waitForSelector("#node-config-dialog-edit-form", { state: "visible" });
  await page.waitForSelector("#node-config-input-name", { state: "visible" });
  await waitForEditTray(page);
}

async function saveConfigDialog(page) {
  await page.locator("#node-config-dialog-ok").click();
  await page.locator("#node-config-dialog-edit-form").waitFor({ state: "hidden" });
}

// Done when the runtime has restarted the flows and announced the new revision over /comms.
async function deploy(page) {
  const nr = harnesses.get(new URL(page.url()).origin);
  const cursor = nr.mark();
  await page.evaluate(() => {
    RED.nodes.dirty(true);
  });
  await page.locator("#red-ui-header-button-deploy").click();
  await nr.waitFor("log", (l) => /Started (flows|modified)/.test(l), { after: cursor });
  await nr.waitFor("deploy", () => true, { after: cursor });
}

async function clearDebug(page) {
  await page.evaluate(() => {
    if (window.RED && RED.debug) {
      RED.debug.clearMessageList(true);
    }
  });
}

async function injectPing(page) {
  const response = await page.request.post(new URL("inject/inject-ping", page.url()).toString());
  if (!response.ok()) {
    throw new Error(`Inject request failed with HTTP ${response.status()}`);
  }
}

async function expectDebugPong(page) {
  await page
    .locator(".red-ui-debug-msg .red-ui-debug-msg-payload", { hasText: /PONG/ })
    .first()
    .waitFor({ timeout: 10000 });
}

async function setSelectValue(page, selector, value) {
  await page.locator(selector).selectOption(value);
  await page.locator(selector).dispatchEvent("change");
}

// About 150 ms after an edit tray opens, Node-RED focuses the first focusable element of the
// tray body (showTray: body.find(":focusable:first")). fill() focuses a field and then sends
// keys in a separate step, so that late focus can take the keys. Call this right after a tray
// opens, before the test types into it. It waits until that same element has the focus.
async function waitForEditTray(page) {
  const tabs = page.locator(".red-ui-tray-body").last().locator(".red-ui-tabs");
  await tabs.first().waitFor({ state: "attached" });
  await page.evaluate(() => {
    $(".red-ui-tray-body").last().find(":focusable:first").attr("data-test-autofocus", "");
  });
  const target = page.locator("[data-test-autofocus]");
  await expect(target).toHaveCount(1);
  await expect(target).toBeFocused();
  await page.evaluate(() => $("[data-test-autofocus]").removeAttr("data-test-autofocus"));
}

// Expect: the field has the value before the change event, so a lost key fails here.
async function setInputValue(page, selector, value) {
  const input = page.locator(selector);
  await input.fill(value);
  await expect(input).toHaveValue(value);
  await input.dispatchEvent("change");
}

async function setCodeEditorValue(page, editorId, value) {
  await page.evaluate(
    ({ editorId, value }) => {
      const stack = RED.editor.getEditStack ? RED.editor.getEditStack() : [];
      const activeEditor = stack.length > 0 ? stack[stack.length - 1].editor : null;
      const editor =
        activeEditor && typeof activeEditor.setValue === "function"
          ? activeEditor
          : typeof ace !== "undefined"
            ? ace.edit(editorId)
            : null;
      if (!editor || typeof editor.setValue !== "function") {
        throw new Error(`No code editor found for ${editorId}`);
      }
      editor.setValue(value, -1);
      if (typeof editor.clearSelection === "function") {
        editor.clearSelection();
      }
    },
    { editorId, value }
  );
}

async function runPingCheck(page) {
  await clearDebug(page);
  await injectPing(page);
  await expectDebugPong(page);
}

module.exports = {
  waitForEditTray,
  openEditor,
  openRedisConfig,
  saveConfigDialog,
  setCodeEditorValue,
  setInputValue,
  setSelectValue,
  startNodeRed,
  deploy,
  runPingCheck,
};
