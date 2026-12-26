// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { SETTINGS_PAGE_MODULES } from "./settings-modules.mjs";

const require = createRequire(import.meta.url);
const { JSDOM } = require(require.resolve("jsdom", { paths: [process.env.HACHIDORI_JSDOM
  || resolve(process.env.XDG_CACHE_HOME || resolve(homedir(), ".cache"), "hachidori-e2e")] }));
const extension = file => readFileSync(new URL(`../extension/${file}`, import.meta.url), "utf8");
const withoutModules = source => source.replace(/^import(?:[^;]+);\s*/gmu, "").replace(/^export\s+/gmu, "");
// Values from the page's realm, compared as data.
const plain = value => JSON.parse(JSON.stringify(value));

// Settings as a user opens it: navigation attached, then stored options adopted.
function fixture(t, { hash = "#advanced", stored = {}, overlayMode = false, version = "0.5.2" } = {}) {
  const dom = new JSDOM(extension("settings.html"), { runScripts: "outside-only", url: `https://settings.example/${hash}` });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.OVERLAY_MODE = overlayMode;
  window.isFirefox = () => false;
  window.HOST_CAPABILITIES = {
    browserShortcuts: !overlayMode, linkButtons: true, externalLinkHost: overlayMode, customJavaScript: true,
    localFileAccessPrompt: !overlayMode, lowMemoryMode: true,
  };
  window.MINING_CAPABILITIES = { screenshot: !overlayMode, browserSpeech: !overlayMode };
  window.chrome = {
    runtime: { getManifest: () => ({ version }), sendMessage: () => Promise.resolve({ ok: true, state: "stopped" }) },
    storage: { onChanged: { addListener() {} }, local: { get: () => Promise.resolve({}) } },
  };
  window.eval(extension("reader-options.js"));
  window.eval(extension("dictionary-group-state.js"));
  for (const [file, exports] of [
    ["recommended-install-client.js", ["createRecommendedInstallClient"]],
    ["debug-log.js", ["DEBUG_LOG", "captureDebugLog", "captureDocumentActions", "formatDebugErrorReport",
      "openDebugLogStore", "recordUserError"]],
    ["settings-dom.js", ["applyPageTheme", "copyFromButton", "setStatusOutput", "showErrorCopy"]],
    ["settings-search.js", ["createSettingsSearch"]],
    ["experimental-settings.js", ["createExperimentalSettings"]],
    ["theme-store.js", ["createThemeStore"]],
    ["activation-settings.js", ["createActivationSettings"]],
    ["dictionary-progress.js", ["formatBytes"]],
    ["memory-settings.js", ["createMemorySettings"]],
    ["word-highlight-note-types.js", ["createWordHighlightNoteTypes"]],
    ["anki-dictionary-markers.js", ["installedDictionaryMarkers"]],
    ["dictionary-name-drafts.js", ["createDictionaryNameDrafts"]],
    ["dictionary-groups.js", ["createDictionaryGroupController"]],
    ["error-text.js", ["describeErrorOrJson"]],
    ["user-script-settings.js", ["createUserScriptSettings"]],
    ["script-store.js", ["createScriptStore"]],
  ]) {
    window.eval(`{ ${withoutModules(extension(file))}\nObject.assign(globalThis, {${exports.join(",")}}); }`);
  }
  const source = withoutModules(SETTINGS_PAGE_MODULES.map(extension).join("\n"));
  assert.ok(source.endsWith("await start();\n"));
  window.eval(source.replace(/await start\(\);\s*$/u, `
    renderInstalledVersion();
    configureBrowserUi();
    renderMiningCapabilityHelp();
    attachSettingsNavigation();
    attachHandlers();
    adoptOptions({ revision: 1, ...${JSON.stringify(stored)} });
    globalThis.readOptions = () => options;
    globalThis.readPending = () => pendingOptions;
    globalThis.readActiveSection = () => activeSection;
  `));
  const el = id => window.document.getElementById(id);
  const visible = () => [...window.document.querySelectorAll("main > section")].filter(node => !node.hidden).map(node => node.id);
  return { window, el, visible };
}

test("Advanced shows the installed manifest version in browser and overlay Settings", t => {
  for (const overlayMode of [false, true]) {
    for (const version of ["0.5.2", "1.2.3.4"]) {
      const { el, visible } = fixture(t, { overlayMode, version });
      assert.deepEqual(visible(), ["advanced"]);
      assert.equal(el("installed-version").textContent, `Hachidori ${version}`);
      assert.ok(el("advanced").contains(el("installed-version")));
    }
  }
});

test("Advanced keeps dictionary experiments and discards removed media settings", async t => {
  const { window, el, visible } = fixture(t, {
    hash: "#media", stored: { experimental: { mediaMining: true }, mediaCapture: { enabled: true } },
  });
  assert.deepEqual(visible(), ["dictionaries"]);
  assert.equal(el("media"), null);
  assert.equal(el("opt-experimental-mediaMining"), null);
  assert.equal(window.document.querySelector('.settings-nav a[href="#media"]'), null);
  assert.equal(Object.hasOwn(window.readOptions(), "mediaCapture"), false);
  assert.equal(Object.hasOwn(window.readOptions().experimental, "mediaMining"), false);
  window.location.hash = "#advanced";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.deepEqual(visible(), ["advanced"]);
  assert.equal(el("experimental-empty").hidden, true);
});

test("the Script Store is part of Advanced → User scripts, with no switch or tab, and installs show in Your scripts at once", async t => {
  const { window, el, visible } = fixture(t, { hash: "#user-scripts", stored: { experimental: { scriptStore: true } } });
  assert.equal(el("script-store"), null, "no section of its own");
  assert.equal(el("advanced-navigation").querySelector('a[href="#script-store"]'), null);
  assert.equal(el("settings-section").querySelector('option[value="script-store"]'), null);
  assert.equal(el("opt-experimental-scriptStore"), null);
  assert.equal(Object.hasOwn(window.readOptions().experimental, "scriptStore"), false);
  assert.deepEqual(visible(), ["user-scripts"]);
  assert.ok(el("user-scripts").contains(el("script-store-settings")));
  el("settings-search").value = "script store";
  el("settings-search").dispatchEvent(new window.Event("input"));
  assert.ok([...el("settings-search-matches").querySelectorAll("strong")].some(node => node.textContent === "User scripts"));
  // Install from the store below; Your scripts above lists it straight away,
  // and deleting it there offers Install again.
  window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ schema: 1, scripts: [{ slug: "texthooker",
    name: "Texthooker", description: "A texthooker.", author: "bee-san", version: "1.0.0", license: "GPL-3.0-or-later",
    javascript: "1;", css: "" }] }) });
  el("script-store-check").click();
  for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setTimeout(resolve, 0));
  el("script-store-list").querySelector('[data-action="install"]').click();
  const names = () => [...el("user-script-list").querySelectorAll(".user-script-name")].map(node => node.textContent);
  assert.deepEqual(names(), ["Texthooker"]);
  assert.equal(el("user-script-empty").hidden, true);
  el("user-script-list").querySelector('[data-action="delete"]').click();
  el("user-script-list").querySelector('[data-action="confirm"]').click();
  assert.deepEqual(names(), []);
  assert.equal(el("script-store-list").querySelector('[data-action="install"]').textContent, "Install");
});

test("the import picker takes Yomitan ZIPs, collections and MDX dictionaries without a switch", t => {
  const { el } = fixture(t);
  assert.equal(el("import-file").accept, ".zip,application/zip,.json,application/json,.mdx,.mdd");
  assert.equal(el("import-file-label").textContent, "Choose dictionary files");
  assert.match(el("import-drop-hint").textContent, /MDX dictionary with its MDD files/u);
  assert.equal(el("opt-experimental-mdxImport"), null);
});

test("Word highlighting is always available in Reading and search, with highlighting initially off", t => {
  const { window, el, visible } = fixture(t, { hash: "#word-highlighting", stored: { wordHighlightKnown: true } });
  const tab = () => el("reading-navigation").querySelector('a[href="#word-highlighting"]');
  const current = () => el("reading-navigation").querySelector('[aria-current="page"]')?.hash;
  const railCurrent = () => window.document.querySelector('.settings-nav [aria-current="page"]')?.hash;
  const pickerOption = () => el("settings-section").querySelector('option[value="word-highlighting"]');
  const search = words => {
    el("settings-search").value = words;
    el("settings-search").dispatchEvent(new window.Event("input"));
    const found = [...el("settings-search-matches").querySelectorAll("strong")].map(node => node.textContent);
    el("settings-search").value = "";
    el("settings-search").dispatchEvent(new window.Event("input"));
    return found;
  };
  assert.equal(window.document.querySelector('.settings-nav a[href="#word-highlighting"]'), null, "no rail link of its own");
  assert.equal(el("opt-experimental-wordHighlighting"), null);
  assert.deepEqual(visible(), ["word-highlighting"]);
  assert.equal(tab().hidden, false);
  assert.equal(el("reading-navigation").hidden, false);
  assert.equal(current(), "#word-highlighting");
  assert.equal(railCurrent(), "#lookup", "Reading stays the rail destination");
  assert.equal(pickerOption().hidden, false);
  assert.deepEqual(search("mark unknown words"), ["Mark unknown words"]);
  assert.equal(el("opt-word-highlight").checked, false, "highlighting itself starts off");
  assert.equal(el("opt-word-highlight-unknown").checked, true);
  assert.equal(el("opt-word-highlight-known").checked, true);
  assert.equal(el("opt-word-highlight-style").value, "underline");
  el("opt-word-highlight").click();
  el("opt-word-highlight-style").value = "background";
  el("opt-word-highlight-style").dispatchEvent(new window.Event("change", { bubbles: true }));
  assert.deepEqual(plain(window.readPending()), { wordHighlightEnabled: true, wordHighlightStyle: "background" });
});

test("turning Word highlighting off keeps its Reading tab and saved presentation", t => {
  const { window, el, visible } = fixture(t, { hash: "#word-highlighting", stored: {
    experimental: { wordHighlighting: true }, wordHighlightEnabled: true, wordHighlightKnown: true, wordHighlightStyle: "color" } });
  assert.deepEqual(visible(), ["word-highlighting"]);
  assert.equal(el("opt-word-highlight").checked, true);
  el("opt-word-highlight").click();
  assert.deepEqual(visible(), ["word-highlighting"]);
  window.location.hash = "#lookup";
  window.dispatchEvent(new window.Event("hashchange"));
  assert.equal(el("reading-navigation").hidden, false);
  assert.deepEqual(plain(window.readPending()), { wordHighlightEnabled: false });
  assert.equal(window.readOptions().wordHighlightKnown, true);
  assert.equal(window.readOptions().wordHighlightStyle, "color");
});

test("Google Docs is a Reading option, on by default, that uses the existing options save", t => {
  const { window, el } = fixture(t);
  const input = el("opt-google-docs");
  assert.equal(input.closest("section").id, "lookup");
  assert.equal(input.checked, true);
  assert.equal(el("opt-experimental-googleDocs"), null);
  input.click();
  assert.deepEqual(plain(window.readPending()), { googleDocs: false });
});

test("YouTube mining is an Anki option, on by default, beside the video mining media it shares", t => {
  const { window, el } = fixture(t);
  const input = el("opt-youtube-mining");
  assert.equal(input.closest("section").id, "anki");
  assert.equal(input.closest("fieldset"), el("opt-video-audio-format").closest("fieldset"));
  assert.equal(el("video-mining-settings").hidden, false);
  assert.equal(input.checked, true);
  assert.equal(el("opt-experimental-youtubeMining"), null);
  input.click();
  assert.deepEqual(plain(window.readPending()), { youtubeMining: false });
});

test("Smaller Anki cards is an Anki option that uses the existing options save", t => {
  const { window, el } = fixture(t);
  const input = el("opt-smaller-anki-cards");
  assert.equal(input.closest("section").id, "anki");
  assert.equal(input.checked, false);
  assert.equal(el("opt-experimental-smallerAnkiCards"), null);
  input.click();
  assert.deepEqual(plain(window.readPending()), { smallerAnkiCards: true });
});
