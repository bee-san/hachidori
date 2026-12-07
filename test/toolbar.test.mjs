// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";

const extension = new URL("../extension/", import.meta.url);
const [html, source, optionsSource, manifest] = await Promise.all([
  readFile(new URL("toolbar.html", extension), "utf8"),
  readFile(new URL("toolbar.js", extension), "utf8"),
  readFile(new URL("reader-options.js", extension), "utf8"),
  readFile(new URL("manifest.json", extension), "utf8").then(JSON.parse),
]);

function node(id) {
  return {
    id, textContent: "", hidden: true, attributes: new Map(), listeners: new Map(), dataset: {}, children: [],
    classList: { values: new Set(), toggle(name, enabled) {
      if (enabled) this.values.add(name); else this.values.delete(name);
    } },
    setAttribute(name, value) { this.attributes.set(name, value); },
    removeAttribute(name) { this.attributes.delete(name); },
    addEventListener(name, callback) { this.listeners.set(name, callback); },
    replaceChildren(...children) { this.children = children; },
    contains: () => false,
  };
}

async function toolbar(stored = {}, { tabUrl = "chrome://newtab/", selection = null } = {}) {
  const nodes = new Map([...html.matchAll(/id="([^"]+)"/gu)].map(([, id]) => [id, node(id)]));
  const requests = [];
  let storageListener;
  let nextWriteReply;
  let openedSettings = 0;
  let closed = 0;
  const searches = [];
  const context = vm.createContext({
    openSearchPage: async (api, mode) => { searches.push(mode); },
    document: { querySelectorAll: () => [...nodes.values()], createElement: () => node("") },
    URL,
    window: { close: () => { closed++; }, addEventListener() {} },
    setInterval() { return 1; }, clearInterval() {},
    // The debug log's own capture is tested in debug-log.test.mjs.
    captureDebugLog: () => ({}), captureDocumentActions() {}, openDebugLogStore() {}, recordUserError() {},
    setDebugLogLanguages() {},
    chrome: {
      storage: {
        local: { async get() { return realm({ options: stored, ...(selection === null ? {} : { languageSelection: selection }) }); } },
        onChanged: { addListener(callback) { storageListener = callback; } },
      },
      tabs: { async query() { return [{ id: 1, url: tabUrl }]; } },
      runtime: {
        async openOptionsPage() { openedSettings++; },
        async sendMessage(message) {
          requests.push(JSON.parse(JSON.stringify(message)));
          if (message.type === "hd_language_selection_write") {
            assert.equal(message.baseRevision, selection.revision);
            selection = { ...selection, revision: selection.revision + 1, rules: message.rules };
            return realm({ ok: true, selection });
          }
          if (message.type === "hd_options_write") {
            if (nextWriteReply) {
              const reply = nextWriteReply;
              nextWriteReply = null;
              return reply;
            }
            assert.equal(message.baseRevision, stored.revision ?? 0);
            stored = { ...stored, ...message.options, revision: (stored.revision ?? 0) + 1 };
            return { ok: true, options: stored };
          }
          throw new Error(`Unexpected request: ${message.type}`);
        },
      },
    },
  });
  // Records as the page's own objects, as chrome.storage gives them.
  const realm = value => vm.runInContext("JSON.parse", context)(JSON.stringify(value));
  vm.runInContext(optionsSource, context);
  const script = source
    .replace(/import \{ extensionApi as chrome \} from "\.\/browser-api\.js";\s*/u, "")
    .replace('import "./reader-options.js";', "")
    .replace(/import \{[^}]*\} from "\.\/debug-log\.js";\s*/u, "")
    .replace(/import \{ openSearchPage \} from "\.\/search-window\.js";\s*/u, "");
  await vm.runInContext(`(async () => { ${script} })()`, context);
  return {
    nodes, requests,
    async click(id) { nodes.get(id).listeners.get("click")(); await setImmediate(); },
    async changed(value) { stored = value; storageListener({ options: { newValue: value } }, "local"); await setImmediate(); },
    conflict(value) { stored = value; nextWriteReply = { ok: false, conflict: true,
      error: "Settings changed. Try again.", options: value }; },
    get openedSettings() { return openedSettings; },
    get closed() { return closed; },
    searches,
  };
}

test("toolbar toggle persists global lookup state and follows external activation settings", async () => {
  assert.equal(manifest.action.default_popup, "toolbar.html");
  const ui = await toolbar({ hoverEnabled: true, revision: 7 });
  assert.equal(ui.nodes.get("lookup-state").textContent, "On");
  assert.equal(ui.requests.length, 0, "opening a default popup does not send requests");
  await ui.click("lookup-toggle");
  assert.deepEqual(ui.requests[0], { target: "hoshidicts-worker", type: "hd_options_write",
    requestId: "toolbar-1", baseRevision: 7, options: { hoverEnabled: false } });
  assert.equal(ui.nodes.get("lookup-toggle").attributes.get("aria-checked"), "false");
  await ui.changed({ hoverEnabled: true, lookupMode: "activation", activationKey: "Alt", revision: 9 });
  assert.equal(ui.nodes.get("activation-hint").textContent, "Hold Alt to scan");
  assert.equal(ui.nodes.get("lookup-state").textContent, "On");
  await ui.changed({ hoverEnabled: true, lookupMode: "activationSticky", activationKey: "MouseMiddle", revision: 10 });
  assert.equal(ui.nodes.get("activation-hint").textContent, "Hold the middle mouse button to scan");
});

test("toolbar conflict displays the committed switch state and allows a fresh retry", async () => {
  const ui = await toolbar({ hoverEnabled: true, revision: 1 });
  ui.conflict({ hoverEnabled: true, revision: 2 });
  await ui.click("lookup-toggle");
  assert.equal(ui.nodes.get("lookup-state").textContent, "On");
  assert.equal(ui.nodes.get("toolbar-error").hidden, false);
  assert.equal(ui.nodes.get("lookup-toggle").disabled, false);
  await ui.click("lookup-toggle");
  assert.equal(ui.requests[1].baseRevision, 2);
  assert.equal(ui.nodes.get("lookup-state").textContent, "Off");
  assert.equal(ui.nodes.get("toolbar-error").hidden, true);
});

test("settings shortcut opens Chrome options and closes the toolbar", async () => {
  const ui = await toolbar();
  await ui.click("open-settings");
  assert.equal(ui.openedSettings, 1);
  assert.equal(ui.closed, 1);
});

test("Search beside Settings opens the search page and follows Reading's switch (#610)", async () => {
  assert.match(html, /id="open-settings"[\s\S]*id="open-search"/u, "Search follows Settings");
  const ui = await toolbar({ revision: 3 });
  assert.equal(ui.nodes.get("open-search").hidden, false, "on by default");
  await ui.click("open-search");
  assert.deepEqual(ui.searches, ["existingOrNewTab"]);
  assert.equal(ui.closed, 1);
  await ui.changed({ revision: 4, showToolbarSearchButton: false });
  assert.equal(ui.nodes.get("open-search").hidden, true);
  await ui.changed({ revision: 5, showToolbarSearchButton: true });
  assert.equal(ui.nodes.get("open-search").hidden, false);
  assert.deepEqual(ui.requests, [], "showing and opening Search write nothing");
});

// docs/profiles.md 10.
test("the toolbar names the profile the tab's site is read with and offers the others for the site", async () => {
  const stored = { revision: 4, hoverEnabled: true, experimental: { profiles: true }, profiles: [
    { id: "ja", language: "ja", settings: { lookupMode: "activation", activationKey: "Shift" } },
    { id: "p-video", language: "ja", name: "Video", settings: { lookupMode: "hover" } },
  ] };
  const selection = { revision: 2, activeProfileId: "ja", autoSwitch: false,
    rules: [{ profileId: "p-video", conditions: [{ type: "domain", value: "youtube.com" }] }] };
  const shown = ui => ["site-profile-caption", "site-profile-name", "site-profile-reason", "activation-hint"]
    .map(id => ui.nodes.get(id).textContent);
  const offers = ui => ui.nodes.get("site-profile-actions").children.map(button => button.textContent);

  const video = await toolbar(stored, { tabUrl: "https://www.youtube.com/watch?v=1", selection });
  assert.equal(video.nodes.get("site-profile").hidden, false);
  assert.deepEqual(shown(video), ["On youtube.com", "Video", "Chosen by a rule", "Hover over Japanese text to scan"],
    "the site's profile needs no key");
  assert.deepEqual(offers(video), ["Use Japanese on this site"]);

  const other = await toolbar(stored, { tabUrl: "https://www.example.org/read", selection });
  assert.deepEqual(shown(other), ["On example.org", "Japanese", "Default profile", "Hold Shift to scan"]);
  assert.deepEqual(offers(other), ["Use Video on this site"]);
  other.nodes.get("site-profile-actions").children[0].listeners.get("click")();
  await setImmediate();
  assert.deepEqual(other.requests, [{ target: "hoshidicts-worker", type: "hd_language_selection_write", requestId: "toolbar-1",
    baseRevision: 2, rules: [{ profileId: "p-video", conditions: [{ type: "domain", value: "youtube.com, example.org" }] }] }]);
  assert.deepEqual(shown(other), ["On example.org", "Video", "Chosen by a rule", "Hover over Japanese text to scan"],
    "the reply is adopted");
  assert.deepEqual(offers(other), ["Use Japanese on this site"]);

  // The browser's own pages have no site to add, and one profile has nothing to choose.
  const internal = await toolbar(stored, { selection });
  assert.equal(internal.nodes.get("site-profile-caption").textContent, "On this page");
  assert.deepEqual(offers(internal), []);
  assert.equal((await toolbar({ revision: 1 }, { tabUrl: "https://www.youtube.com/" })).nodes.get("site-profile").hidden, true);
  assert.equal((await toolbar({ ...stored, experimental: { profiles: false } }, { tabUrl: "https://www.youtube.com/", selection }))
    .nodes.get("site-profile").hidden, true, "hidden while Profiles is off");
});
