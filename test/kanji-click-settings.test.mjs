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
const settle = () => new Promise(resolve => setTimeout(resolve, 200));

const PACKAGE = (id, title, extra = {}) => ({ id, title, revision: "1", enabled: true, favorite: false, displayName: null,
  termCount: 1, frequencyCount: 0, pitchCount: 0, kanjiCount: 0, mediaCount: 0, path: `/dicts/g/${id}`, ...extra });
const KANJIDIC = PACKAGE("a".repeat(32), "KANJIDIC", { termCount: 0, kanjiCount: 1 });
const BEES = PACKAGE("b".repeat(32), "Bee's Kanji");
const GROUP = { id: "kanji-group", name: "Kanji", dictionaryIds: [KANJIDIC.id, BEES.id] };
const GROUP_VALUE = JSON.stringify({ kind: "tabGroup", id: GROUP.id });

// Settings as a user opens it on Reading with two dictionaries and one group.
function fixture(t, kanjiClickDictionary) {
  const dom = new JSDOM(extension("settings.html"), { runScripts: "outside-only", url: "https://settings.example/#lookup" });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.OVERLAY_MODE = false;
  window.isFirefox = () => false;
  window.HOST_CAPABILITIES = {
    browserShortcuts: true, linkButtons: true, externalLinkHost: false, customJavaScript: true,
    localFileAccessPrompt: true, lowMemoryMode: true,
  };
  window.MINING_CAPABILITIES = { screenshot: true, browserSpeech: true };
  const writes = [], applied = [];
  window.chrome = {
    runtime: { sendMessage(message) {
      if (message.type === "hd_options_write") {
        writes.push(message.options);
        return Promise.resolve({ ok: true, options: { ...message.options, revision: message.baseRevision + 1 } });
      }
      if (message.type === "hd_apply_state") {
        applied.push(message.dictionaries);
        return Promise.resolve({ ok: true, state: { schemaVersion: 1, revision: message.baseRevision + 1,
          dictionaries: message.dictionaries, groups: [GROUP] } });
      }
      return Promise.resolve({ ok: true, ready: true, loading: false, dictionaryCount: 2, failedDictionaries: [] });
    } },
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
    ["anki-dictionary-markers.js", ["installedDictionaryMarkers"]],
    ["dictionary-name-drafts.js", ["createDictionaryNameDrafts"]],
    ["dictionary-groups.js", ["createDictionaryGroupController", "normaliseDictionaryGroups"]],
    ["error-text.js", ["describeErrorOrJson"]],
    ["custom-dictionary.js", ["CUSTOM_DICTIONARY_ID", "CUSTOM_DICTIONARY_TITLE"]],
    ["recommended-dictionaries.js", ["RECOMMENDED_DICTIONARIES"]],
    ["managed-dictionary-source.js", ["effectiveDictionarySchedule", "managedDictionarySource",
      "nextDictionaryUpdateCheck", "normaliseUpdateSettings", "recommendedDictionaryInstalled"]],
  ]) {
    window.eval(`{ ${withoutModules(extension(file))}\nObject.assign(globalThis, {${exports.join(",")}}); }`);
  }
  const source = withoutModules(SETTINGS_PAGE_MODULES.map(extension).join("\n"));
  assert.ok(source.endsWith("await start();\n"));
  window.eval(source.replace(/await start\(\);\s*$/u, `
    configureBrowserUi();
    renderMiningCapabilityHelp();
    attachSettingsNavigation();
    attachHandlers();
    adoptOptions({ revision: 1, kanjiClickDictionary: ${JSON.stringify(kanjiClickDictionary)} });
    globalThis.adoptState = state => { dictionaryState = state; renderDictionaryState(); };
    globalThis.currentOptions = () => options;
  `));
  const state = (revision, groups) => ({ schemaVersion: 1, revision, groups, dictionaries: [KANJIDIC, BEES] });
  window.adoptState(state(2, [GROUP]));
  const select = window.document.getElementById("opt-kanji-dictionary");
  const choices = () => [...select.children].map(node => node.tagName === "OPTGROUP"
    ? [node.label, [...node.children].map(option => [option.textContent, option.value])]
    : [node.textContent, node.value]);
  return { window, select, choices, state, writes, applied };
}

test("the chooser lists groups after the dictionaries and saves a group by its stable ID", async t => {
  const { window, select, choices, writes } = fixture(t, "");
  assert.deepEqual(choices(), [
    ["Automatic — use every kanji dictionary", ""],
    ["Kanji dictionaries", [["KANJIDIC", JSON.stringify({ title: "KANJIDIC", kind: "kanji" })]]],
    ["Term dictionaries — requires a matching single-kanji entry", [["Bee's Kanji", JSON.stringify({ title: "Bee's Kanji", kind: "term" })]]],
    ["Groups", [["Kanji", GROUP_VALUE]]],
  ]);
  select.value = GROUP_VALUE;
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
  await settle();
  assert.equal(JSON.stringify(writes), JSON.stringify([{ kanjiClickDictionary: { kind: "tabGroup", id: GROUP.id } }]));
  assert.equal(select.value, GROUP_VALUE);
});

test("a saved group keeps a focused chooser through rerenders and resets when the group is removed", async t => {
  const { window, select, choices, state } = fixture(t, { kind: "tabGroup", id: GROUP.id });
  assert.equal(select.value, GROUP_VALUE);
  const groupOption = select.querySelector(`option[value='${GROUP_VALUE}']`);
  // The chooser is on Design. A browser focuses a rendered control only (jsdom
  // too, since 30.1.2), so show its section, as opening Design does; this
  // fixture loads only what the chooser needs, not Design's own controllers.
  window.document.getElementById("design").hidden = false;
  select.focus();
  window.adoptState(state(3, [{ ...GROUP, name: "Kanji sources" }]));
  assert.equal(select.querySelector(`option[value='${GROUP_VALUE}']`), groupOption, "a focused chooser is not rebuilt");
  assert.equal(select.value, GROUP_VALUE);
  select.blur();
  select.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true }));
  assert.notEqual(window.document.activeElement, select);
  assert.deepEqual(choices().at(-1), ["Groups", [["Kanji sources", GROUP_VALUE]]], "focusout applies the newer label");
  assert.equal(select.value, GROUP_VALUE);
  window.adoptState(state(4, []));
  assert.equal(window.currentOptions().kanjiClickDictionary, "", "a removed group resets the option");
  assert.equal(select.value, "");
  assert.equal(select.querySelector("optgroup[label=Groups]"), null, "no groups, no group choices");
});

test("Settings keeps a disabled kanji source selected and restores its choice when re-enabled", t => {
  const selection = { title: BEES.title, kind: "term" };
  const { window, select, writes, state } = fixture(t, selection);
  const value = JSON.stringify(selection);
  window.adoptState({ ...state(3, [GROUP]), dictionaries: [KANJIDIC, { ...BEES, enabled: false }] });
  assert.equal(JSON.stringify(window.currentOptions().kanjiClickDictionary), value);
  assert.equal(select.value, value);
  assert.match(select.selectedOptions[0].textContent, /not available/u);
  assert.equal(writes.length, 0);
  window.adoptState(state(4, [GROUP]));
  assert.equal(select.value, value);
  assert.equal(select.selectedOptions[0].textContent, BEES.title);
  assert.equal(JSON.stringify(window.currentOptions().kanjiClickDictionary), value);
});

test("Only show for clicked kanji is saved with the dictionary, and its row says when no click opens it", async t => {
  const { window, select, applied } = fixture(t, { title: KANJIDIC.title, kind: "kanji" });
  const row = () => window.document.querySelector(`.dict-row[data-dictionary-id="${BEES.id}"]`);
  const note = () => row().querySelector(".dict-kanji-click-note");
  const toggle = async () => {
    row().querySelector(".dict-kanji-click-only").click();
    await settle();
  };
  assert.equal(row().querySelector(".dict-kanji-click-only").checked, false);
  assert.equal(note().hidden, true);

  await toggle();
  assert.equal(applied[0].find(({ id }) => id === BEES.id).kanjiClickOnly, true);
  assert.equal("kanjiClickOnly" in applied[0].find(({ id }) => id === KANJIDIC.id), false);
  assert.match(note().textContent, /not chosen for them/u);
  assert.equal(note().querySelector("a").hidden, false);
  assert.equal(select.value, JSON.stringify({ title: KANJIDIC.title, kind: "kanji" }), "the choice is left alone");

  // Choosing it, by itself or in a group, answers the note.
  for (const value of [JSON.stringify({ title: BEES.title, kind: "term" }), GROUP_VALUE]) {
    select.value = value;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
    await settle();
    assert.equal(note().textContent.trim().startsWith("Only for clicked kanji"), true);
    assert.equal(note().querySelector("a").hidden, true, value);
  }

  await toggle();
  assert.equal("kanjiClickOnly" in applied[1].find(({ id }) => id === BEES.id), false);
  assert.equal(note().hidden, true);
});

test("Details shows each dictionary's Anki markers, copies them whole and says when a title gives none", async t => {
  const { window, state } = fixture(t, "");
  const id = letter => letter.repeat(32);
  window.adoptState({ ...state(3, []), dictionaries: [PACKAGE(id("c"), "言ノ果テ ことば"),
    PACKAGE(id("d"), "Jitendex.org [2026-08-11]", { displayName: "Jitendex", frequencyCount: 1 }), KANJIDIC,
    PACKAGE(id("e"), "Twin", { termCount: 0, frequencyCount: 1 }), PACKAGE(id("f"), "Twin!", { termCount: 0, frequencyCount: 1 }),
    PACKAGE(id("0"), "Pitch only", { termCount: 0, pitchCount: 1 })] });
  const row = letter => window.document.querySelector(`.dict-row[data-dictionary-id="${id(letter)}"]`);
  const markers = letter => [...row(letter).querySelectorAll(".dict-marker code")].map(code => code.textContent);
  assert.deepEqual(markers("c"), [`{single-glossary-id--${id("c")}}`]);
  assert.deepEqual(markers("d"), ["{single-glossary-jitendex}", "{single-frequency-jitendexorg-2026-08-11}",
    "{single-frequency-number-jitendexorg-2026-08-11}"]);
  assert.deepEqual(markers("a"), [`{single-glossary-id--${id("a")}}`], "a kanji dictionary's entries have a marker too");
  assert.deepEqual(markers("e"), []);
  assert.match(row("e").querySelector(".dict-markers").textContent, /^Anki frequency marker None: .*another dictionary's title/u);
  assert.equal(row("0").querySelector(".dict-markers").hidden, true);

  let copied = null;
  Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { copied = text; } } });
  const copy = row("d").querySelector(".dict-copy-glossary");
  assert.equal(copy.getAttribute("aria-description"), "Anki marker for Jitendex.org [2026-08-11]");
  copy.click();
  await settle();
  assert.equal(copied, "{single-glossary-jitendex}");
  assert.equal(copy.textContent, "Copied");
});
