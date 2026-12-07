// {glossary-selection}, {monolingual-definition} and {bilingual-definition} (#681).
// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createAnkiDefinitionRenderer } from "../extension/anki-glossary.js";
import { buildAnkiFields } from "../extension/anki-values.js";
import { createAnkiWorkerService, profileTemplateKey } from "../extension/anki-worker.js";
import { ankiRequestFixture } from "./anki-request-fixture.mjs";
const require = createRequire(import.meta.url);
const { JSDOM } = require(require.resolve("jsdom", { paths: [process.env.HACHIDORI_JSDOM || resolve(homedir(), ".cache/hachidori-e2e")] }));

const row = (dictionary, glossary = '["definition"]') => ({ dictionary, glossary, definitionTags: "", termTags: "" });
const request = patch => ({ generation: 3, term: { expression: "猫", reading: "ねこ", rules: "", frequencies: [], pitches: [],
  glossaries: [row("Bilingual"), row("Mono B"), row("Mono A")] },
  trace: [], sentence: "猫だ。", matchOffset: 0, matched: "猫", dictionaryAliases: {}, dictionaryStyles: [], dictionaryMedia: [],
  frequencyDictionaries: [], definitionGroups: { monolingual: ["Mono A", "Mono B"], bilingual: ["Bilingual"] }, ...patch });
const fields = async (source, value) => (await buildAnkiFields(source, { Back: { value, overwriteMode: "coalesce" } }, {
  definition: options => `${options.dictionary}${options.passage ? `+${options.passage.text}` : ""}`,
})).Back;

test("a passage selected in the popup is bold at the same place in the Anki field", async t => {
  const dom = new JSDOM("<!doctype html>");
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const source = request();
  source.term.glossaries = [row("A", '["cat"]'),
    row("B", JSON.stringify([{ type: "structured-content", content: ["cat nap\n", { tag: "em", content: "cat" }, " nap again"] }])),
    row("B", '["another row"]')];
  // The popup's own rendering of dictionary B, with its second "cat nap" selected across the <em>.
  const popup = document.createElement("div");
  for (const glossary of source.term.glossaries.slice(1)) {
    globalThis.HDGlossary.appendTextOnlyGlossary(document, popup, glossary.glossary, { dictionary: "B" });
  }
  const texts = [];
  const walker = document.createTreeWalker(popup, 4);
  while (walker.nextNode()) texts.push(walker.currentNode);
  const emphasised = texts.find(text => text.parentElement.closest("em"));
  const after = texts[texts.indexOf(emphasised) + 1];
  const range = document.createRange();
  range.setStart(emphasised, 0);
  range.setEnd(after, " nap".length);
  const passage = globalThis.HDGlossary.glossaryPassage(range, [popup]);
  assert.deepEqual(passage, { text: "catnap", occurrence: 1 });

  const render = createAnkiDefinitionRenderer(document, source);
  const holder = document.createElement("div");
  holder.innerHTML = await render({ dictionary: "B", passage });
  assert.equal(holder.querySelectorAll("li[data-dictionary]").length, 2, "the chosen dictionary's whole definition");
  assert.deepEqual([...holder.querySelectorAll("b")].map(bold => bold.textContent), ["cat", "nap"]);
  assert.ok(holder.querySelector("em b"), "the first occurrence is left alone");
  assert.doesNotMatch(holder.textContent, /^cat$/mu);
  // Text the field does not have changes nothing.
  assert.doesNotMatch(await render({ dictionary: "B", passage: { text: "missing", occurrence: 0 } }), /<b>/u);
  range.selectNodeContents(document.body);
  assert.equal(globalThis.HDGlossary.glossaryPassage(range, []), null);
});

test("{glossary-selection} exports the chosen dictionary, or else the first available", async () => {
  assert.equal(await fields(request(), "{glossary-selection}"), "Bilingual");
  const chosen = { dictionary: "Mono B", text: "def", occurrence: 0 };
  assert.equal(await fields(request({ glossarySelection: chosen }), "{glossary-selection}"), "Mono B+def");
  // A dictionary's name was selected, or text outside this note's definitions.
  assert.equal(await fields(request({ glossarySelection: { dictionary: "Mono B" } }), "{glossary-selection}"), "Mono B");
  assert.equal(await fields(request({ glossarySelection: { dictionary: "Frequency", text: "1" } }), "{glossary-selection}"), "Bilingual");
});

test("group markers keep to their group: the chosen dictionary inside it, else its first with an entry", async () => {
  const both = "{monolingual-definition}|{bilingual-definition}";
  assert.equal(await fields(request(), both), "Mono A|Bilingual");
  assert.equal(await fields(request({ glossarySelection: { dictionary: "Mono B", text: "def", occurrence: 0 } }), both),
    "Mono B+def|Bilingual");
  assert.equal(await fields(request({ definitionGroups: { monolingual: ["Missing", "Mono B"], bilingual: [] } }), both), "Mono B|");
  assert.equal(await fields(request({ definitionGroups: undefined }), both), "|");
});

// The choices are ordinary profile options: a writer that does not know them
// (an older linked browser) leaves them alone, and a new profile starts without them.
test("the group choices are profile options that other writers' patches keep", async () => {
  const { applyOptionsPatch, projectOptions, validateOptionsPatch, PROFILE_OPTION_KEYS } = globalThis.HDReaderOptions;
  const { newProfileSettings } = await import("../extension/profile-state.js");
  assert.ok(["ankiMonolingualGroup", "ankiBilingualGroup"].every(key => PROFILE_OPTION_KEYS.includes(key)));
  assert.throws(() => validateOptionsPatch({ ankiMonolingualGroup: 7 }), /invalid reader option/u);
  const saved = applyOptionsPatch({ revision: 1 }, validateOptionsPatch({ ankiMonolingualGroup: "mono", ankiBilingualGroup: "bi" }));
  const later = projectOptions(applyOptionsPatch(saved, { popupTheme: "light", anki: projectOptions(saved).anki }));
  assert.deepEqual([later.ankiMonolingualGroup, later.ankiBilingualGroup], ["mono", "bi"]);
  const copied = newProfileSettings(later, { language: "en" });
  assert.equal(Object.hasOwn(copied, "ankiMonolingualGroup") || Object.hasOwn(copied, "ankiBilingualGroup"), false);
});

// Regrouping dictionaries between a preflight and Add refuses the stale Add,
// and a linked browser cannot supply its own groups. A custom button may write
// a group marker its Template does not use (More custom buttons).
test("the worker binds the chosen groups' dictionaries to its checked configuration", async () => {
  const f = ankiRequestFixture();
  f.options.ankiMonolingualGroup = "mono";
  f.options.anki = globalThis.HDReaderOptions.normaliseAnki({ model: "Basic",
    fieldTemplates: { Front: { value: "{expression}", overwriteMode: "coalesce" },
      Back: { value: "{glossary}", overwriteMode: "coalesce" } } });
  const templateId = f.options.anki.templates[0].id;
  f.options.customButtons = [{ id: "mono", type: "anki", label: "Monolingual", templateId,
    markers: { glossary: "monolingual-definition" } }];
  let groups = [{ id: "mono", dictionaries: ["Mono A", "Mono B"] }];
  const service = createAnkiWorkerService({ gateway: f.gateway, readOptions: async () => f.options,
    readGroups: async () => structuredClone(groups), readDictionaries: async () => [],
    duplicateIndex: { async recordWrite() {} },
    engine: async () => ({ ready: true, loading: false, generation: 3 }),
    offscreen: async message => ({ media: [], fields: await buildAnkiFields(message.request, message.templates, {
      definition: options => options.dictionary,
    }) }),
  });
  const button = profileTemplateKey(undefined, templateId, "mono");
  const [plainKey, configKey] = [(await service.status(templateId)).configKey, (await service.status(button)).configKey];
  const source = request({ configKey, templateId: button, definitionGroups: { monolingual: ["Bilingual"] } });
  assert.equal((await service.submit(source)).state, "added");
  assert.equal([...f.notes.values()][0].Back, "Mono A");
  groups = [{ id: "mono", dictionaries: ["Mono B", "Mono A"] }];
  assert.equal((await service.status(templateId)).configKey, plainKey, "a Template without the markers is not bound to the groups");
  assert.notEqual((await service.status(button)).configKey, configKey);
  await assert.rejects(service.submit(source), /configuration changed/iu);
});
