// SPDX-License-Identifier: GPL-3.0-or-later
//
// Settings in jsdom with a language registry (docs/languages.md 5 and 7), for
// the capability and per-profile Settings tests. The page's modules run as
// one script, as in the existing Settings harnesses; the fake worker answers
// options and dictionary-state requests with the profile layer's own writer
// and raises storage events as the real worker's writes do.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { SETTINGS_PAGE_MODULES } from "./settings-modules.mjs";

const require = createRequire(import.meta.url);
const { JSDOM } = require(require.resolve("jsdom", { paths: [process.env.HACHIDORI_JSDOM
  || resolve(process.env.XDG_CACHE_HOME || resolve(homedir(), ".cache"), "hachidori-e2e")] }));
export const extension = file => readFileSync(new URL(`../extension/${file}`, import.meta.url), "utf8");
const withoutModules = source => source.replace(/^import(?:[^;]+);\s*/gmu, "").replace(/^export\s+/gmu, "");
export const LANGUAGES = JSON.parse(readFileSync(new URL("./data/profile-languages.json", import.meta.url), "utf8"));
delete LANGUAGES.$comment;
export const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
export const settle = (ms = 20) => new Promise(resolveWait => setTimeout(resolveWait, ms));

export const PACKAGE = (id, title, extra = {}) => ({ id, title, revision: "1", enabled: true, favorite: false,
  displayName: null, termCount: 1, frequencyCount: 0, pitchCount: 0, kanjiCount: 0, mediaCount: 0,
  path: `/dicts/g/${id}`, ...extra });

// A registry as registry.js publishes it: get(code) and the pack codes.
export function registryOf(languages) {
  return { get: code => languages[code] ?? null, codes: Object.keys(languages) };
}

/**
 * Settings opened at `hash` over `stored` records. `languages` is the registry
 * the page finds (null: none, as in a page without registry.js). `onMessage`
 * may answer a runtime message before the fake worker does.
 */
export function openSettings(t, { hash = "#dictionaries", stored = {}, languages = LANGUAGES, onMessage = null,
  packs = {} } = {}) {
  const dom = new JSDOM(extension("settings.html"), { runScripts: "outside-only", url: `https://settings.example/${hash}` });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.OVERLAY_MODE = false;
  window.isFirefox = () => false;
  window.HOST_CAPABILITIES = {
    browserShortcuts: true, linkButtons: true, externalLinkHost: false, customJavaScript: true,
    localFileAccessPrompt: false, lowMemoryMode: true,
  };
  window.MINING_CAPABILITIES = { screenshot: true, browserSpeech: true };
  if (languages !== null) window.HDLanguages = registryOf(languages);
  const records = structuredClone(stored);
  const messages = [];
  const storageListeners = new Set();
  function emit(changes) {
    for (const listener of storageListeners) listener(changes, "local");
  }
  function write(values) {
    const changes = {};
    for (const [key, value] of Object.entries(values)) {
      changes[key] = { oldValue: records[key], newValue: structuredClone(value) };
      records[key] = structuredClone(value);
    }
    emit(structuredClone(changes));
  }
  const reader = () => window.HDReaderOptions;
  const revisionOf = record => (Number.isInteger(record?.revision) ? record.revision : 0);
  const emptyState = () => ({ schemaVersion: 1, revision: 0, dictionaries: [], groups: [] });
  // A profile's view merged into the state, as the worker's hd_state_cas does.
  function commitView(message) {
    const current = records.dictionaryState ?? emptyState();
    if (message.baseRevision !== revisionOf(current)) return { ok: false, conflict: true, error: "conflict", state: current };
    const next = reader().hasDictionaryProfiles(current)
      ? window.mergeDictionaryView(current, message.profileId ?? "ja", { dictionaries: message.dictionaries,
        groups: message.groups ?? reader().projectDictionaryState(current, message.profileId ?? "ja").groups })
      : { ...current, dictionaries: message.dictionaries, groups: message.groups ?? current.groups };
    const state = { ...next, revision: revisionOf(current) + 1 };
    write({ dictionaryState: state });
    return { ok: true, state };
  }
  function worker(message) {
    switch (message.type) {
      case "hd_language_selection_write": {
        const current = reader().normaliseLanguageSelection(records.languageSelection);
        if (message.baseRevision !== current.revision) return { ok: false, conflict: true, error: "conflict", selection: current };
        const rules = message.rules ?? current.rules ?? [];
        const selection = { revision: current.revision + 1, activeProfileId: message.activeProfileId ?? current.activeProfileId,
          autoSwitch: message.autoSwitch ?? current.autoSwitch, ...(rules.length === 0 ? {} : { rules }) };
        write({ languageSelection: selection });
        return { ok: true, selection };
      }
      case "hd_profile_add": {
        const options = window.optionsWithProfiles(records.options ?? { revision: 0 });
        const source = options.profiles.find(profile => profile.id === (message.copyFrom ?? "ja"));
        const descriptor = languages?.[message.language] ?? null;
        options.profiles = [...options.profiles, { id: message.language, language: message.language,
          settings: window.newProfileSettings(source.settings, descriptor), packSettings: window.packSettingDefaults(descriptor) }];
        const state = window.dictionaryStateWithProfiles(records.dictionaryState ?? emptyState());
        state.profiles = { ...state.profiles, [message.language]: { dictionaries: [], groups: [] } };
        state.revision += 1;
        write({ options: { ...options, revision: revisionOf(records.options) + 1 }, dictionaryState: state });
        return { ok: true, state, languages: options.profiles.map(profile => profile.language) };
      }
      case "hd_profile_remove": {
        const options = structuredClone(records.options);
        if (message.profileId !== undefined) options.profiles = options.profiles.filter(profile => profile.id !== message.profileId);
        const state = structuredClone(records.dictionaryState);
        if (message.profileId !== undefined) delete state.profiles[message.profileId];
        state.revision += 1;
        write({ options: { ...options, revision: revisionOf(records.options) + 1 }, dictionaryState: state });
        return { ok: true, state };
      }
      case "hd_state_cas":
      case "hd_apply_state":
        return commitView(message);
      case "hd_remove": {
        // The engine removes the package from every profile.
        const state = structuredClone(records.dictionaryState);
        state.dictionaries = state.dictionaries.filter(row => row.id !== message.id);
        for (const profile of Object.values(state.profiles ?? {})) {
          profile.dictionaries = profile.dictionaries.filter(entry => entry.id !== message.id);
        }
        state.revision += 1;
        write({ dictionaryState: state });
        return { ok: true, state };
      }
      case "hd_custom_save":
        return { ok: true, state: records.dictionaryState,
          document: { schemaVersion: 1, revision: message.baseDocumentRevision + 1,
            semanticRevision: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945", text: message.text } };
      case "hd_options_write": {
        const current = records.options;
        const revision = Number.isInteger(current?.revision) ? current.revision : 0;
        if (message.baseRevision !== revision) {
          return { ok: false, conflict: true, error: "Settings changed in another page.", options: current ?? { revision } };
        }
        const patch = reader().validateOptionsPatch(message.options);
        let next = reader().applyOptionsPatch(current, patch, message.profileId ?? "ja");
        if (message.packSettings !== undefined) next = reader().applyPackSettingsPatch(next, message.packSettings, message.profileId);
        next = { ...next, revision: revision + 1 };
        write({ options: next });
        return { ok: true, options: next };
      }
      case "hd_state_read":
        return { ok: true, state: records.dictionaryState ?? { schemaVersion: 1, revision: 0, dictionaries: [], groups: [] } };
      case "hd_status":
        return { ok: true, ready: true, loading: false, failedDictionaries: [] };
      case "hd_custom_read": {
        const language = reader().profiles(records.options).find(profile => profile.id === (message.profileId ?? "ja"))?.language;
        return { ok: true, document: window.customDictionaryDocumentFor(records.customDictionarySource, language ?? "ja"),
          state: records.dictionaryState };
      }
      default:
        return { ok: true };
    }
  }
  window.chrome = {
    runtime: {
      getManifest: () => JSON.parse(extension("manifest.json")),
      async sendMessage(message) {
        messages.push(structuredClone(message));
        const answered = await onMessage?.(message, { records, write });
        return answered ?? worker(message);
      },
      onMessage: { addListener() {} },
    },
    storage: {
      onChanged: { addListener(listener) { storageListeners.add(listener); } },
      local: {
        async get(keys) {
          const list = keys === null || keys === undefined ? Object.keys(records)
            : (Array.isArray(keys) ? keys : [keys]);
          return structuredClone(Object.fromEntries(list.filter(key => records[key] !== undefined)
            .map(key => [key, records[key]])));
        },
      },
    },
    permissions: { contains: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
    commands: { getAll: async () => [] },
  };
  window.eval(extension("reader-options.js"));
  window.eval(extension("dictionary-group-state.js"));
  window.eval(extension("external-links.js"));
  for (const [file, exports] of [
    ["recommended-install-client.js", ["createRecommendedInstallClient"]],
    ["debug-log.js", ["DEBUG_LOG", "captureDebugLog", "captureDocumentActions", "formatDebugErrorReport",
      "openDebugLogStore", "recordUserError", "setDebugLogLanguages"]],
    ["settings-dom.js", ["applyPageTheme", "copyFromButton", "setStatusOutput", "showErrorCopy", "reorderSettingsRows",
      "createChangeRunner"]],
    ["settings-search.js", ["createSettingsSearch"]],
    ["experimental-settings.js", ["createExperimentalSettings"]],
    ["theme-store.js", ["createThemeStore", "applyDesignSettings"]],
    ["activation-settings.js", ["createActivationSettings"]],
    ["dictionary-progress.js", ["formatBytes"]],
    ["memory-settings.js", ["createMemorySettings"]],
    ["anki-dictionary-markers.js", ["installedDictionaryMarkers"]],
    ["dictionary-name-drafts.js", ["createDictionaryNameDrafts", "renameWithBaseline"]],
    ["dictionary-groups.js", ["createDictionaryGroupController", "normaliseDictionaryGroups"]],
    ["error-text.js", ["describeErrorOrJson"]],
    ["custom-dictionary.js", ["CUSTOM_DICTIONARY_ID", "CUSTOM_DICTIONARY_TITLE", "CUSTOM_DICTIONARY_SOURCE_KEY",
      "normaliseCustomDictionaryDocument", "parseCustomDictionary", "customDictionaryDocumentFor",
      "personalDictionaryIdentity", "personalDictionaryLanguage", "languageEntryCount", "personalDictionaryRules"]],
    ["profile-state.js", ["heldLanguages", "isPersonalPackage", "profileLanguages", "optionsWithProfiles",
      "dictionaryStateWithProfiles", "mergeDictionaryView", "newProfileSettings", "packSettingDefaults"]],
    ["recommended-dictionaries.js", ["RECOMMENDED_DICTIONARIES", "packDictionaryItem", "packDictionaryLinks"]],
    ["managed-dictionary-source.js", ["effectiveDictionarySchedule", "managedDictionarySource",
      "nextDictionaryUpdateCheck", "normaliseUpdateSettings", "recommendedDictionaryInstalled"]],
    ["keybind-settings.js", ["createKeybindSettingsController", "KEYBIND_OPTION_LABELS", "formatKeybind"]],
    ["custom-button-settings.js", ["createCustomButtonSettings", "validateLinkButton"]],
    ["setup-state.js", ["SETUP_STATE_KEY", "normaliseSetupState", "setupIncomplete"]],
    ["dictionary-import.js", ["dictionaryImportMatches", "dictionaryImportTarget", "describeRevisionComparison",
      "compareDictionaryRevisions", "mdxImportNotes"]],
    ["dictionary-import-errors.js", ["dictionaryImportError"]],
    ["dictionary-import-attempts.js", ["IMPORT_ATTEMPTS", "importWithRetries"]],
    ["profile-rules-settings.js", ["createProfileRules"]],
    ["word-highlight-note-types.js", ["createWordHighlightNoteTypes"]],
  ]) {
    window.eval(`{ ${withoutModules(extension(file))}\nObject.assign(globalThis, {${exports.join(",")}}); }`);
  }
  // Import reads an archive's index.json; tests name the identity they want.
  window.__archiveIdentities = new Map();
  window.eval(`async function readDictionaryArchiveIdentity(file) {
    return globalThis.__archiveIdentities.get(file.name) ?? { title: file.name, revision: "1", indexUrl: null, downloadUrl: null };
  }`);
  window.URL.createObjectURL ??= () => "blob:settings.example/archive";
  window.URL.revokeObjectURL ??= () => {};
  // The theme catalogue the Theme Store and Design's filter read.
  const catalogue = JSON.parse(extension("vendor/themes/index.json"));
  // ...and each pack's vendored language.json (docs/languages.md 9.1).
  window.fetch = async url => {
    const pack = String(url).match(/vendor\/languages\/([a-z]{2,3})\/language\.json$/u);
    if (pack) return packs[pack[1]] ? { ok: true, json: async () => packs[pack[1]] } : { ok: false, status: 404 };
    return { ok: true, json: async () => catalogue };
  };
  // The modules Settings imports on demand (docs/languages.md 5, 7.5), which a
  // script evaluated in jsdom cannot import itself.
  for (const [file, exports] of [["profile-settings.js", ["createProfileSettings"]],
    ["language-settings.js", ["renderLanguageSettings"]]]) {
    window.eval(`globalThis[${JSON.stringify(file)}] = (() => { ${withoutModules(extension(file))}\nreturn { ${exports.join(",")} }; })();`);
  }
  let source = withoutModules(SETTINGS_PAGE_MODULES.map(extension).join("\n"));
  for (const file of ["profile-settings.js", "language-settings.js"]) {
    const specifier = `import("./${file}")`;
    assert.ok(source.includes(specifier), specifier);
    source = source.replaceAll(specifier, `Promise.resolve(globalThis[${JSON.stringify(file)}])`);
  }
  assert.ok(source.endsWith("await start();\n"));
  window.eval(source.replace(/await start\(\);\s*$/u, `
    globalThis.__settings = {
      start,
      options: () => options,
      pending: () => pendingOptions,
      activeSection: () => activeSection,
      editedProfile: () => editedProfile,
      // Edits a profile as the Language menu does, for the capability tests.
      edit(profile) { editedProfile = profile; renderOptions(); },
      dictionaries: () => dictionaries,
      dictionaryState: () => dictionaryState,
      storedDictionaryState: () => storedDictionaryState,
      reloadDictionaries: () => reloadDictionaries(),
      render: () => renderOptions(),
    };
  `));
  const page = window.__settings;
  const el = id => window.document.getElementById(id);
  const visible = () => [...window.document.querySelectorAll("main > section")].filter(node => !node.hidden).map(node => node.id);
  function search(words) {
    el("settings-search").value = words;
    el("settings-search").dispatchEvent(new window.Event("input"));
    const found = [...el("settings-search-matches").querySelectorAll("strong")].map(node => node.textContent);
    el("settings-search").value = "";
    el("settings-search").dispatchEvent(new window.Event("input"));
    return found;
  }
  function navigate(section) {
    window.location.hash = `#${section}`;
    window.dispatchEvent(new window.Event("hashchange"));
  }
  return { window, document: window.document, el, page, records, messages, write, visible, search, navigate };
}
