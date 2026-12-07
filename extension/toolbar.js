// SPDX-License-Identifier: GPL-3.0-or-later
import { extensionApi as chrome } from "./browser-api.js";
import "./reader-options.js";
import { captureDebugLog, captureDocumentActions, openDebugLogStore, recordUserError, setDebugLogLanguages } from "./debug-log.js";
import { openSearchPage } from "./search-window.js";

// Settings → Advanced → Get debug info includes what failed here.
captureDocumentActions(document, captureDebugLog(window, {
  context: "toolbar", store: openDebugLogStore(window.indexedDB),
}));

const {
  activationLabel, normaliseOptions, hasProfiles, profiles, activeProfileId, LANGUAGE_SELECTION_KEY,
  normaliseLanguageSelection, languagesEnabled, projectOptions, profileUsable, matchProfileRule, siteDomain,
  rulesWithSiteProfile,
} = globalThis.HDReaderOptions;
const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map(node => [node.id, node]));
let options = null;
let storedOptions = null;
let selection = null;
// The page the popup sits over, as `{hostname, href}`; null for a page lookups do not read by address.
let site = null;
let linkedAddress = null;
let revision = -1;
let pending = false;
let requestCounter = 0;

function adoptOptions(stored) {
  const nextRevision = Number.isInteger(stored?.revision) && stored.revision >= 0 ? stored.revision : 0;
  // Settings and the startup page skip an equal revision; the toolbar adopts
  // it again and re-renders.
  if (nextRevision < revision) return;
  revision = nextRevision;
  // This page's debug log redacts the profiles' languages too (docs/languages.md
  // 8.5); records without profiles leave it as it is.
  if (hasProfiles(stored) || hasProfiles(storedOptions)) setDebugLogLanguages(profiles(stored).map(profile => profile.language));
  storedOptions = stored ?? null;
  options = normaliseOptions(stored);
  render();
}

function languageName(code) {
  const name = globalThis.HDLanguages?.get?.(code)?.name;
  if (typeof name === "string") return name;
  if (code === "ja") return "Japanese";
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

// The profiles once the records have them (docs/languages.md 16.2); none in
// the single-profile shape or while Multiple languages is off, whose toolbar
// is today's.
function profileList() {
  return hasProfiles(storedOptions) && languagesEnabled(storedOptions) ? profiles(storedOptions) : [];
}

// With two or more profiles, a radio group above today's controls, one
// button per language; a click makes it this browser's language. One radio
// is a tab stop and the arrow keys choose the next one (the ARIA radio group
// pattern); state changes update the radios in place, so focus stays.
let languageActive = null;

function renderLanguages(list, active) {
  let row = elements["language-switcher"];
  if (list.length < 2) {
    row?.remove();
    delete elements["language-switcher"];
    return;
  }
  if (!row) {
    row = document.createElement("div");
    row.id = "language-switcher";
    row.className = "language-switcher";
    row.setAttribute("role", "radiogroup");
    row.setAttribute("aria-label", "Language");
    row.addEventListener("keydown", onLanguageKey);
    elements["lookup-toggle"].before(row);
    elements["language-switcher"] = row;
  }
  languageActive = active;
  const key = JSON.stringify(list.map(profile => [profile.id, profile.language]));
  if (row.dataset.key !== key) {
    row.dataset.key = key;
    row.replaceChildren(...list.map(profile => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "language-choice";
      button.setAttribute("role", "radio");
      button.dataset.profileId = profile.id;
      const descriptor = globalThis.HDLanguages?.get?.(profile.language);
      const name = document.createElement("span");
      name.textContent = languageName(profile.language);
      button.append(name);
      if (typeof descriptor?.nativeName === "string" && descriptor.nativeName !== name.textContent) {
        const native = document.createElement("span");
        native.className = "language-native";
        native.lang = descriptor.bcp47 ?? profile.language;
        native.dir = descriptor.direction === "rtl" ? "rtl" : "ltr";
        native.textContent = descriptor.nativeName;
        button.append(native);
      }
      button.addEventListener("click", () => {
        if (profile.id !== languageActive) void run(() => chooseLanguage(profile.id));
      });
      return button;
    }));
  }
  for (const button of row.querySelectorAll(".language-choice")) {
    const checked = button.dataset.profileId === active;
    button.setAttribute("aria-checked", String(checked));
    button.tabIndex = checked ? 0 : -1;
    // aria-disabled rather than disabled, which would drop a focused radio's focus.
    if (pending) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
  }
}

function onLanguageKey(event) {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
  if (step === undefined) return;
  const radios = [...elements["language-switcher"].querySelectorAll(".language-choice")];
  const index = radios.indexOf(document.activeElement);
  if (index < 0) return;
  event.preventDefault();
  const next = radios[(index + step + radios.length) % radios.length];
  next.focus();
  next.click();
}

// The profiles a rule may pick (docs/profiles.md 4).
function switchableProfiles() {
  return hasProfiles(storedOptions) ? profiles(storedOptions).filter(profile => profileUsable(storedOptions, profile)) : [];
}

function profileLabel(profile) {
  return profile.name ?? languageName(profile.language);
}

// With two or more profiles a rule may pick, the profile this tab's page is
// read with and a button for each other one, "Use {name} on this site"
// (docs/profiles.md 10). A key held on the page may still pick another.
function renderSiteProfile(list, current, ruled) {
  elements["site-profile"].hidden = list.length < 2 || current === undefined;
  if (elements["site-profile"].hidden) return;
  elements["site-profile-caption"].textContent = site === null ? "On this page" : `On ${siteDomain(site.hostname)}`;
  elements["site-profile-name"].textContent = profileLabel(current);
  elements["site-profile-reason"].textContent = ruled ? "Chosen by a rule" : "Default profile";
  const actions = elements["site-profile-actions"];
  const others = site === null ? [] : list.filter(profile => profile.id !== current.id);
  const key = JSON.stringify(others.map(profile => [profile.id, profileLabel(profile)]));
  if (actions.dataset.key !== key) {
    // The pressed button goes with its profile now in use; focus moves to the next offer.
    const focused = actions.contains(document.activeElement);
    actions.dataset.key = key;
    actions.replaceChildren(...others.map(profile => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "site-profile-use";
      button.textContent = `Use ${profileLabel(profile)} on this site`;
      button.addEventListener("click", () => { void run(() => useOnSite(profile.id)); });
      return button;
    }));
    if (focused) actions.firstElementChild?.focus();
  }
  // aria-disabled rather than disabled, which would drop a focused button's focus.
  for (const button of actions.children) {
    if (pending) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
  }
}

function render() {
  elements["lookup-toggle"].disabled = pending || !options;
  if (!options) return;
  const list = profileList();
  const active = list.length > 0 ? activeProfileId(storedOptions, selection) : "ja";
  const language = list.find(profile => profile.id === active)?.language ?? "ja";
  renderLanguages(list, active);
  // The profile this tab's page is read with: the first rule matching its
  // address names it, else the default profile (docs/profiles.md 7.2).
  const switchable = switchableProfiles();
  const ruled = site === null ? null
    : matchProfileRule(selection, switchable.map(profile => profile.id), { ...site, modifiers: [], popupLevel: 0 });
  const current = profiles(storedOptions).find(profile => profile.id === (ruled ?? activeProfileId(storedOptions, selection)));
  renderSiteProfile(switchable, current, ruled !== null);
  // "Japanese lookups" while the only profile is Japanese (docs/languages.md 16.2).
  const onlyJapanese = list.length === 0 || (list.length === 1 && language === "ja");
  elements["lookup-toggle"].setAttribute("aria-label", onlyJapanese ? "Japanese lookups" : "Lookups");
  elements["lookup-toggle"].setAttribute("aria-checked", String(options.hoverEnabled));
  elements["lookup-state"].textContent = options.hoverEnabled ? "On" : "Off";
  elements["open-search"].hidden = !options.showToolbarSearchButton;
  // Activation is the profile's own (docs/profiles.md 7.1): the hint names
  // the one this tab's page is read with.
  const reading = current === undefined ? options : projectOptions(storedOptions, current.id);
  const activeHint = reading.lookupMode !== "hover"
    ? `Hold ${activationLabel(reading.activationKey)} to scan` : `Hover over ${languageName(current?.language ?? language)} text to scan`;
  elements["activation-hint"].textContent = options.hoverEnabled ? activeHint : "Lookups paused";
}

// This browser's choice (docs/languages.md 4.4): `fields()` are worked out
// from the selection as it is. A choice made meanwhile in another page wins;
// the click asks once more against it.
async function writeSelection(fields) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reply = await chrome.runtime.sendMessage({ target: "hoshidicts-worker", type: "hd_language_selection_write",
      requestId: `toolbar-${++requestCounter}`, baseRevision: normaliseLanguageSelection(selection).revision, ...fields() });
    if (reply?.selection) adoptSelection(reply.selection);
    if (reply?.ok) return;
    if (reply?.conflict !== true) throw new Error(reply?.error || "Hachidori did not reply. Please try again.");
  }
  throw new Error("The language changed in another page. Please try again.");
}

function chooseLanguage(profileId) {
  return writeSelection(() => ({ activeProfileId: profileId }));
}

// "Use {name} on this site": the site joins the profile's website rule.
function useOnSite(profileId) {
  return writeSelection(() => ({
    rules: rulesWithSiteProfile(selection, switchableProfiles().map(profile => profile.id), profileId, site),
  }));
}

function adoptSelection(value) {
  selection = value ?? null;
  render();
}

function showError(error) {
  elements["toolbar-error"].textContent = error instanceof Error ? error.message : String(error);
  elements["toolbar-error"].hidden = false;
  recordUserError(window, "toolbar-error", elements["toolbar-error"].textContent, error);
}

async function send(type, fields = {}, target = "hoshidicts-worker") {
  const reply = await chrome.runtime.sendMessage({ target, type, requestId: `toolbar-${++requestCounter}`, ...fields });
  if (reply?.options) adoptOptions(reply.options);
  if (!reply?.ok) throw new Error(reply?.error || "Hachidori did not reply. Please try again.");
  return reply;
}

async function writeOptions(patch) {
  await send("hd_options_write", { baseRevision: revision, options: patch }, "hoshidicts-worker");
}

async function run(action) {
  if (pending) return;
  pending = true;
  elements["toolbar-error"].hidden = true;
  render();
  try { await action(); }
  catch (error) { showError(error); }
  finally { pending = false; render(); }
}

// A linked install shows where its lookups go and whether that host answers.
function adoptSharing(stored) {
  linkedAddress = typeof stored?.client?.address === "string" ? stored.client.address : null;
  elements["toolbar-sharing"].hidden = linkedAddress === null;
  if (linkedAddress === null) elements["toolbar-sharing"].textContent = "";
}

async function refreshSharing() {
  if (linkedAddress === null) return;
  try {
    const status = await send("hd_sharing_status", {}, "hachidori-sharing");
    elements["toolbar-sharing"].textContent = status.sharing?.client?.connected
      ? "Linked to another Hachidori" : "Linked Hachidori not reachable";
  } catch (error) { showError(error); }
}

elements["lookup-toggle"].addEventListener("click", () => {
  void run(() => writeOptions({ hoverEnabled: !options.hoverEnabled }));
});
elements["open-settings"].addEventListener("click", () => {
  void run(async () => { await chrome.runtime.openOptionsPage(); window.close(); });
});
// Yomitan's action popup Search: the open search page, or a new tab with it.
elements["open-search"].addEventListener("click", () => {
  void run(async () => { await openSearchPage(chrome, "existingOrNewTab"); window.close(); });
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  // Adopted in commit order whatever its revision (docs/languages.md 4.4).
  if (changes[LANGUAGE_SELECTION_KEY]) selection = changes[LANGUAGE_SELECTION_KEY].newValue ?? null;
  if (changes.options) {
    adoptOptions(changes.options.newValue);
  } else if (changes[LANGUAGE_SELECTION_KEY]) render();
  if (changes.sharing) {
    adoptSharing(changes.sharing.newValue);
    void refreshSharing();
  }
});

try {
  const [stored, [tab]] = await Promise.all([chrome.storage.local.get(["options", "sharing", LANGUAGE_SELECTION_KEY]),
    chrome.tabs.query({ active: true, currentWindow: true })]);
  selection = stored[LANGUAGE_SELECTION_KEY] ?? null;
  // A web page's address; the browser's own pages and files have no site.
  const url = URL.parse(tab?.url ?? "");
  site = /^https?:$/u.test(url?.protocol ?? "") ? { hostname: url.hostname, href: url.href } : null;
  adoptOptions(stored.options);
  adoptSharing(stored.sharing);
  await refreshSharing();
} catch (error) { showError(error); }
const sharingPoll = setInterval(() => { void refreshSharing(); }, 1000);
window.addEventListener("pagehide", () => clearInterval(sharingPoll), { once: true });
