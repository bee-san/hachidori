// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import test from "node:test";
import { buildAnkiFields } from "../extension/anki-values.js";
import { installedDictionaryMarkers } from "../extension/anki-dictionary-markers.js";

const VARIANTS = [{}, { brief: true }, { noDictionary: true }, { plain: true }, { plain: true, noDictionary: true }];
const ENDINGS = ["", "-brief", "-no-dictionary", "-plain", "-plain-no-dictionary"];
const id = number => String(number).padStart(32, "0");
const terms = (number, title, displayName = null) => ({ id: id(number), title, displayName, enabled: true,
  termCount: 1, kanjiCount: 0, frequencyCount: 0 });
const frequencies = (number, title, patch = {}) => ({ id: id(number), title, displayName: null, enabled: true,
  termCount: 0, kanjiCount: 0, frequencyCount: 1, ...patch });
const idMarker = number => `single-glossary-id--${id(number)}`;

// Mines a word that only `present` have, as content.js asks for it, and gives
// what each marker's field holds.
async function mine(installed, present, names) {
  const request = { term: { expression: "食べる", reading: "たべる", rules: "",
    glossaries: present.filter(entry => entry.termCount > 0)
      .map(({ title }) => ({ dictionary: title, glossary: "[]", definitionTags: "", termTags: "" })),
    frequencies: present.filter(entry => entry.frequencyCount > 0)
      .map(({ title }, index) => ({ dictionary: title, frequencies: [{ value: index + 1, displayValue: null }] })), pitches: [] },
  trace: [], sentence: "食べる", matched: "食べる", matchOffset: 0,
  dictionaryAliases: Object.fromEntries(installed.filter(entry => entry.displayName).map(entry => [entry.title, entry.displayName])),
  dictionaryIds: Object.fromEntries(installed.map(entry => [entry.title, entry.id])),
  frequencyDictionaries: installed.filter(entry => entry.enabled && entry.frequencyCount > 0).map(entry => entry.title) };
  const templates = Object.fromEntries(names.map(name => [name, { value: `{${name}}`, overwriteMode: "coalesce" }]));
  return buildAnkiFields(request, templates, { definition: options => JSON.stringify(options) });
}

const subsets = values => values.reduce((all, value) => [...all, ...all.map(set => [...set, value])], [[]]);

test("a dictionary shown as 言ノ果テ ことば has a marker that fills the field without anything typed", async () => {
  const installed = [terms(1, "言ノ果テ ことば"), terms(2, "Other")];
  const name = installedDictionaryMarkers(installed).get(id(1)).glossary;
  assert.equal(name, `single-glossary-id--${id(1)}`);
  // The marker its reader found by way of Yomitan keeps working beside it.
  const written = "single-glossary-言ノ果テ-ことば";
  assert.deepEqual(await mine(installed, installed, [name, written]), {
    [name]: '&#123;"dictionary":"言ノ果テ ことば"&#125;', [written]: '&#123;"dictionary":"言ノ果テ ことば"&#125;' });
  const named = installedDictionaryMarkers([terms(1, "Kotoba [2026-12-26]", "言ノ果テ ことば")]).get(id(1)).glossary;
  assert.equal(named, written, "as a Display name the same words are the marker");
});

test("a Display name that another dictionary can answer gives way to the package ID", () => {
  const markers = installedDictionaryMarkers([
    terms(1, "Jitendex.org [2026-08-11]", "Jitendex"),
    terms(2, "Same A", "Same_Name"), terms(3, "Same B", "same name"),
    terms(4, "Taken by a title", "Daijirin"), terms(5, "DAIJIRIN"),
    terms(6, "Punctuation", "!!!"),
    terms(7, "Taken by a variant", "Daijirin plain"),
    terms(8, "Own title", "Own title brief"),
  ]);
  assert.equal(markers.get(id(1)).glossary, "single-glossary-jitendex");
  for (const number of [2, 3, 4, 5, 6, 7, 8]) assert.equal(markers.get(id(number)).glossary, idMarker(number), `${number}`);
});

test("whichever dictionaries have the word, a marker fills its field with its own dictionary only", async () => {
  const installed = [terms(1, "Jitendex.org [2026-08-11]", "Jitendex"), terms(2, "Same A", "Same_Name"), terms(3, "Same B", "same name"),
    terms(4, "Taken by a title", "Daijirin"), terms(5, "Daijirin"), terms(6, "Taken by a variant", "Daijirin plain"),
    terms(7, "Kotoba brief"), terms(8, "First", "Kotoba")];
  const markers = installedDictionaryMarkers(installed);
  for (const present of subsets(installed)) {
    const names = installed.flatMap(entry => ENDINGS.map(ending => `${markers.get(entry.id).glossary}${ending}`));
    const fields = await mine(installed, present, names);
    for (const entry of installed) {
      for (const [index, ending] of ENDINGS.entries()) {
        const name = `${markers.get(entry.id).glossary}${ending}`;
        const expected = present.includes(entry) ? JSON.stringify({ dictionary: entry.title, ...VARIANTS[index] }) : "";
        assert.equal(fields[name].replaceAll("&#123;", "{").replaceAll("&#125;", "}"), expected,
          `${name} with ${present.map(({ title }) => title).join(", ")}`);
      }
    }
  }
});

test("frequency dictionaries keep their title markers, and none is offered that means two of them", async () => {
  const installed = [frequencies(1, "JPDB v2.2"), frequencies(2, "Twin A!"), frequencies(3, "Twin A"), frequencies(4, "㋕"),
    terms(5, "Terms only"), frequencies(6, "Both kinds", { termCount: 1 })];
  const markers = installedDictionaryMarkers(installed);
  assert.deepEqual(markers.get(id(1)), { glossary: null, frequency: "single-frequency-jpdb-v22",
    frequencyNumber: "single-frequency-number-jpdb-v22" });
  for (const number of [2, 3, 4, 5]) {
    assert.equal(markers.get(id(number)).frequency, null, `${number}`);
    assert.equal(markers.get(id(number)).frequencyNumber, null, `${number}`);
  }
  assert.deepEqual(markers.get(id(6)), { glossary: idMarker(6), frequency: "single-frequency-both-kinds",
    frequencyNumber: "single-frequency-number-both-kinds" });
  const { frequency, frequencyNumber } = markers.get(id(1));
  assert.deepEqual(await mine(installed, [installed[0]], [frequency, frequencyNumber]), {
    [frequency]: '<ul style="text-align: left;"><li>JPDB v2.2: 1</li></ul>', [frequencyNumber]: "1" });
});
