// {glossary-selection}, {monolingual-definition} and {bilingual-definition}
// (#681) through the production popup, a real pointer and the Anki exporter.
// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { answerAnkiConnect } from "./anki-connect-fake.mjs";
import { popupRoot } from "./chrome-popup-root.mjs";
import { buildTitledZip } from "./make-fixture.mjs";
import "../extension/reader-options.js";
const root = resolve(import.meta.dirname, "..");
const require = createRequire(resolve(root, "test/tooling/package.json"));
const puppeteer = require("puppeteer-core");
const chromeBuild = JSON.parse(readFileSync(resolve(root, "test/tooling/package.json"), "utf8")).config.chrome;
const chrome = process.env.HACHIDORI_CHROME || resolve(root, `test/tmp/browsers/chrome/linux-${chromeBuild}/chrome-linux64/chrome`);
const profile = mkdtempSync(resolve(tmpdir(), "hachidori-glossary-selection-"));
const evidence = resolve(root, "test/tmp/ci/glossary-selection");
mkdirSync(evidence, { recursive: true });
const notes = [];
const server = createServer(async (request, response) => {
  if (request.url !== "/anki") {
    response.end('<!doctype html><meta charset="utf-8"><style>body{font:32px sans-serif;padding:50px}</style><span id="word">猫</span>');
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const reply = await answerAnkiConnect(JSON.parse(Buffer.concat(chunks)), async (action, params) => {
    if (action === "deckNames") return ["Default"];
    if (action === "modelNames") return ["Basic"];
    if (action === "modelFieldNames") return ["Front", "Chosen", "Monolingual", "Bilingual"];
    if (action === "findNotes") return [];
    if (action === "canAddNotesWithErrorDetail") return params.notes.map(() => ({ canAdd: true, error: null }));
    if (action === "addNote") { notes.push(params.note.fields); return notes.length; }
    throw new Error(`Unexpected Anki action ${action}`);
  });
  response.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  response.end(JSON.stringify(reply));
});
let browser;
try {
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await puppeteer.launch({ executablePath: chrome, headless: true, enableExtensions: true, userDataDir: profile,
    args: [`--disable-extensions-except=${resolve(root, "extension")}`, `--load-extension=${resolve(root, "extension")}`,
      "--disable-gpu", "--disable-dev-shm-usage", "--no-sandbox", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  const worker = await browser.waitForTarget(target => target.type() === "service_worker" && target.url().endsWith("/background.js"));
  const extensionOrigin = `chrome-extension://${new URL(worker.url()).host}`;
  const settings = await browser.newPage();
  settings.setDefaultTimeout(120_000);
  await settings.setViewport({ width: 1100, height: 900, deviceScaleFactor: 2 });
  await settings.goto(`${extensionOrigin}/settings.html#anki`);
  await settings.waitForFunction(async () => {
    const status = await chrome.runtime.sendMessage({ target: "hoshidicts-offscreen", type: "hd_status" });
    return status.ok && status.ready && !status.loading;
  }, { polling: 100 });
  // Two bilingual and two monolingual dictionaries; the last has two rows and a repeated passage.
  const DICTIONARIES = [["Bilingual one", ["cat (animal)"]], ["Bilingual two", ["a feline; a cat"]], ["Monolingual one", ["ネコ科の動物。"]],
    ["Monolingual two", [{ type: "structured-content", content: ["猫 repeated ", { tag: "em", content: "猫 repeated" }, " suffix"] }]]];
  for (const [title, gloss] of DICTIONARIES) {
    const archive = buildTitledZip(title, { terms: [["猫", "ねこ", "", "", 1, gloss, 1, ""],
      ...(title === "Monolingual two" ? [["猫", "ねこ", "", "", 1, ["another row"], 2, ""]] : [])] });
    await settings.evaluate(async base64 => {
      const blobUrl = URL.createObjectURL(new Blob([Uint8Array.from(atob(base64), character => character.charCodeAt(0))]));
      try {
        const reply = await chrome.runtime.sendMessage({ target: "hoshidicts-offscreen", type: "hd_import",
          requestId: `selection-${crypto.randomUUID()}`, blobUrl, fileName: "selection.zip" });
        if (!reply.ok) throw new Error(reply.error);
      } finally { URL.revokeObjectURL(blobUrl); }
    }, archive.toString("base64"));
  }
  await settings.evaluate(async () => {
    const { dictionaryState: state } = await chrome.storage.local.get("dictionaryState");
    const ids = prefix => state.dictionaries.filter(row => row.title.startsWith(prefix)).map(row => row.id);
    const reply = await chrome.runtime.sendMessage({ target: "hoshidicts-worker", type: "hd_state_cas",
      baseRevision: state.revision, dictionaries: state.dictionaries,
      groups: [{ id: "mono", name: "Monolingual", dictionaryIds: ids("Monolingual") },
        { id: "bi", name: "Bilingual", dictionaryIds: ids("Bilingual") }] });
    if (!reply.ok) throw new Error(reply.error);
  });
  const { anki } = globalThis.HDReaderOptions.normaliseOptions({});
  const update = patch => settings.evaluate(async next => {
    const { options } = await chrome.storage.local.get("options");
    const reply = await chrome.runtime.sendMessage({ target: "hoshidicts-worker", type: "hd_options_write",
      baseRevision: options?.revision ?? 0, options: next });
    if (!reply.ok) throw new Error(reply.error);
  }, patch);
  const field = value => ({ value, overwriteMode: "coalesce" });
  await update({ hoverEnabled: true, lookupMode: "hover", popupWidthPx: 620, popupHeightPx: 560, audioSources: [],
    anki: { ...anki, url: `${origin}/anki`, model: "Basic", duplicateBehavior: "new", fieldTemplates: {
      Front: field("{expression}"), Chosen: field("{glossary-selection}"),
      Monolingual: field("{monolingual-definition}"), Bilingual: field("{bilingual-definition}") } } });

  // Settings → Anki → Definition fields: the real pickers save the groups.
  await settings.bringToFront();
  await settings.reload();
  await settings.waitForSelector('#opt-anki-monolingual-group option[value="mono"]');
  await settings.select("#opt-anki-monolingual-group", "mono");
  await settings.select("#opt-anki-bilingual-group", "bi");
  await settings.waitForFunction(async () => {
    const stored = JSON.stringify((await chrome.storage.local.get("options")).options);
    return stored.includes('"ankiMonolingualGroup":"mono"') && stored.includes('"ankiBilingualGroup":"bi"');
  }, { polling: 100 });
  for (const [name, palette] of [["light", "girlypop"], ["dark", "default"], ["contrast", "high-contrast"]]) {
    await update({ popupTheme: palette });
    await settings.waitForFunction(expected => document.documentElement.dataset.hoshidictsTheme === expected, { polling: 100 }, palette);
    // Clips are page coordinates.
    const clip = await settings.$eval("#anki-definition-groups", node => {
      node.scrollIntoView({ block: "center" });
      const rect = node.getBoundingClientRect();
      return { x: rect.left + scrollX - 12, y: rect.top + scrollY - 44, width: rect.width + 24, height: rect.height + 56 };
    });
    await settings.screenshot({ path: resolve(evidence, `settings-${name}.png`), clip });
  }
  console.log("ok Settings: the pickers saved both groups");

  const page = await browser.newPage();
  await page.setViewport({ width: 900, height: 760, deviceScaleFactor: 2 });
  const popup = popupRoot(page, `${origin}/`);
  // Opens the popup in `theme`, selects `text` (its last occurrence) in the
  // popup and presses that entry's Add with the real pointer.
  async function mine(theme, text, screenshot) {
    await update({ popupTheme: theme });
    await page.goto(`${origin}/`);
    await page.bringToFront();
    await page.mouse.move(2, 2);
    const word = await page.$eval("#word", node => {
      const rect = node.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(word.x, word.y);
    await popup.waitFor(shadow => [...shadow.querySelectorAll(".gsm-hoshidicts-mine-button")]
      .some(button => button.dataset.state === "ready" || button.dataset.state === "add-duplicate"));
    const add = await popup.evaluate((shadow, wanted) => {
      const walker = document.createTreeWalker(shadow.querySelector(".gsm-hoshidicts-popup"), NodeFilter.SHOW_TEXT);
      let node;
      while (walker.nextNode()) if (walker.currentNode.data.includes(wanted)) node = walker.currentNode;
      const range = document.createRange();
      const offset = node.data.lastIndexOf(wanted);
      range.setStart(node, offset);
      range.setEnd(node, offset + wanted.length);
      const selection = shadow.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      node.parentElement.scrollIntoView({ block: "center" });
      // JL, Bee and Crystal give each dictionary its own Add.
      const button = node.parentElement.closest(".gsm-hoshidicts-entry")?.querySelector(".gsm-hoshidicts-mine-button")
        ?? shadow.querySelector(".gsm-hoshidicts-mine-button");
      const rect = button.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }, text);
    if (screenshot) await page.screenshot({ path: resolve(evidence, screenshot) });
    const previous = notes.length;
    await page.mouse.click(add.x, add.y);
    const deadline = Date.now() + 30_000;
    while (notes.length === previous && Date.now() < deadline) await new Promise(done => setTimeout(done, 50));
    assert.equal(notes.length, previous + 1, `${theme}: one Add creates one note`);
    return notes.at(-1);
  }
  for (const theme of ["default", "jl", "bee", "nazeka", "crystal"]) {
    const note = await mine(theme, "猫 repeated", theme === "default" ? "popup-dark.png" : null);
    assert.match(note.Chosen, /猫 repeated <em[^>]*><b>猫 repeated<\/b><\/em>/u, `${theme}: the selected occurrence is bold, not the first`);
    assert.equal(note.Chosen.match(/<b>/gu).length, 1, `${theme}: only the passage is bold`);
    assert.match(note.Chosen, /another row/u, `${theme}: the dictionary's whole definition is exported`);
    assert.doesNotMatch(note.Chosen, /feline|animal|ネコ科/u, `${theme}: no other dictionary is exported`);
    assert.equal(note.Monolingual, note.Chosen, `${theme}: the monolingual field takes the selection in its group`);
    console.log(`ok ${theme}: selected passage bold in the chosen dictionary's definition`);
  }
  // A dictionary's name chooses it; the other group keeps its own first dictionary.
  const named = await mine("girlypop", "Bilingual two", "popup-light.png");
  assert.match(named.Chosen, /a feline; a cat/u);
  assert.doesNotMatch(named.Chosen, /<b>|animal|repeated/u);
  assert.equal(named.Bilingual, named.Chosen);
  assert.match(named.Monolingual, /ネコ科の動物。/u);
  assert.doesNotMatch(named.Monolingual, /feline|repeated/u);
  console.log("ok a selected dictionary name chooses its definition; the monolingual field keeps its group's first");
  // Nothing in a definition selected: the first available of each.
  const plain = await mine("default", "ねこ");
  assert.match(plain.Chosen, /cat \(animal\)/u);
  assert.match(plain.Bilingual, /cat \(animal\)/u);
  assert.match(plain.Monolingual, /ネコ科の動物。/u);
  console.log("ok no definition selected: the first available definition, and each group's first");
  console.log("PASS glossary selection");
} finally {
  await browser?.close();
  await new Promise(done => server.close(done));
  rmSync(profile, { recursive: true, force: true });
}
