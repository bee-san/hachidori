// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { resolve } from "node:path";

const require = createRequire(import.meta.url);
const { JSDOM } = require(require.resolve("jsdom", { paths: [process.env.HACHIDORI_JSDOM
  || resolve(process.env.XDG_CACHE_HOME || resolve(homedir(), ".cache"), "hachidori-e2e")] }));
const RESULT = { matched: "食べました", deinflected: "食べる", trace: [
  { name: "-た", description: "Past tense" }, { name: "-ます", description: "Polite" },
], term: { expression: "食べる", reading: "たべる", rules: "v1", pitches: [], glossaries: [
  { dictionary: "Jitendex", glossary: JSON.stringify(["to eat"]), termTags: "v1" },
], frequencies: [{ dictionary: "Jiten", frequencies: [
  { value: 191, displayValue: "191" }, { value: 14200, displayValue: "14,200㋕" },
] }] } };

function fixture(t) {
  const dom = new JSDOM('<p>昨日すき焼きを食べました</p><div id="popup"></div>',
    { pretendToBeVisual: true, runScripts: "outside-only", url: "https://extension.test" });
  const { window } = dom;
  const { document } = window;
  for (const file of ["reader-options.js", "external-links.js", "render/glossary.js", "render/popup.js"]) {
    window.eval(readFileSync(new URL(`../extension/${file}`, import.meta.url), "utf8"));
  }
  const { HDReaderOptions, HDGlossary, HDPopup } = window;
  const popup = document.getElementById("popup");
  const view = HDPopup.createPopupView({ document, window, popup,
    appendExpressionRuby: HDGlossary.appendExpressionRuby,
    createPronunciationPitchAccent: HDGlossary.createPronunciationPitchAccent,
    appendTextOnlyGlossary: HDGlossary.appendTextOnlyGlossary,
    parseTagList: HDGlossary.parseTagList, positionPopup() {},
  });
  const source = document.querySelector("p");
  const candidate = { anchor: source, query: RESULT.matched, sentence: source.textContent,
    sourceElements: [source], matchOffset: 7 };
  t.after(() => { view.destroy(); window.close(); });
  return { popup, view, candidate, options: HDReaderOptions, api: HDPopup, render: (options, result = RESULT) => {
    view.renderResults([result], candidate, options);
    return popup.querySelector(".gsm-hoshidicts-primary-metadata-capsule");
  } };
}

test("fresh and partial stored options default to numeric frequencies while explicit display choices survive", t => {
  const { options } = fixture(t);
  for (const stored of [{}, { popupWidthPx: 640 }]) {
    const value = options.normaliseOptions(stored);
    assert.equal(value.showFrequencyDictionaryNames, false);
    assert.equal(value.compactFrequencyNumbers, false);
    assert.equal(value.hidePopupGrammarTags, true);
  }
  const chosen = options.normaliseOptions({ showFrequencyDictionaryNames: true, compactFrequencyNumbers: true,
    hidePopupGrammarTags: false });
  assert.equal(chosen.showFrequencyDictionaryNames, true);
  assert.equal(chosen.compactFrequencyNumbers, true);
  assert.equal(chosen.hidePopupGrammarTags, false);
});

// The class path from the frequency tag down to its values, so the first
// entry's capsule and a later entry's metadata row can be compared as DOM
// shape rather than by their (different) numbers.
function tagShape(tag) {
  return [tag.className, ...[...tag.querySelectorAll("*")].map(node => node.className)];
}

test("the first entry's frequency tags share the later entries' Yomitan-like tag structure", t => {
  const f = fixture(t);
  const defaults = f.options.normaliseOptions({});
  const second = { ...RESULT, term: { ...RESULT.term, expression: "食う", reading: "くう", frequencies: [
    { dictionary: "Jiten", frequencies: [{ value: 2048, displayValue: "2,048" }, { value: 3100, displayValue: "3,100㋕" }] },
  ] } };
  const cases = [
    { ...defaults },
    { ...defaults, showFrequencyDictionaryNames: true },
    { ...defaults, averageFrequency: true, dictionaryPresentation: [{ title: "Jiten", frequencyMode: "rank-based" }] },
  ];
  for (const options of cases) {
    f.view.renderResults([RESULT, second], f.candidate, { ...options, expandAll: true });
    const capsule = f.popup.querySelector(".gsm-hoshidicts-primary-metadata-capsule");
    const primary = capsule.querySelector(".gsm-hoshidicts-primary-frequencies > .gsm-hoshidicts-tag-frequency");
    const later = f.popup.querySelectorAll(".gsm-hoshidicts-entry")[1]
      .querySelector(".gsm-hoshidicts-frequency-metadata > .gsm-hoshidicts-tag-frequency");
    assert.ok(primary, "first entry keeps a frequency tag in its capsule");
    assert.ok(later, "second entry renders a frequency tag in its metadata row");
    assert.deepEqual(tagShape(primary), tagShape(later));
    assert.equal(Boolean(primary.querySelector(".gsm-hoshidicts-frequency-source")),
      Boolean(options.showFrequencyDictionaryNames || options.averageFrequency));
    assert.equal(f.popup.querySelector(".gsm-hoshidicts-primary-frequency-label"), null);
    assert.equal(f.popup.querySelector(".gsm-hoshidicts-primary-frequencies-default"), null);
    assert.equal(f.popup.querySelector(".gsm-hoshidicts-primary-frequencies[data-average]"), null);
  }
});

test("the default Jiten frequency is a plain tag that preserves the kana marker", t => {
  const f = fixture(t);
  for (const options of [undefined, f.options.normaliseOptions({})]) {
    const capsule = f.render(options);
    const entry = f.popup.querySelector(".gsm-hoshidicts-entry");
    const frequencies = capsule.querySelector(".gsm-hoshidicts-primary-frequencies");
    assert.equal(capsule.textContent, "191 · 14,200㋕");
    assert.equal(capsule.getAttribute("aria-label"), "Entry metadata");
    assert.equal(capsule.closest(".gsm-hoshidicts-entry"), entry);
    assert.equal(f.popup.querySelector(".gsm-hoshidicts-primary-header").contains(capsule), false);
    assert.equal(f.popup.querySelector(".gsm-hoshidicts-metadata-strip"), null);
    assert.equal(f.popup.querySelector(".gsm-hoshidicts-primary-grammar"), null);
    assert.equal(capsule.querySelector(".gsm-hoshidicts-frequency-source"), null);
    assert.equal(frequencies.className, "gsm-hoshidicts-primary-frequencies");
    assert.deepEqual(
      [...frequencies.querySelectorAll(".gsm-hoshidicts-frequency-value")].map(node => node.textContent),
      ["191", "14,200㋕"]
    );
    const frequency = capsule.querySelector(".gsm-hoshidicts-tag-frequency");
    assert.equal(frequency.title, "Jiten");
    assert.match(frequency.getAttribute("aria-label"), /Jiten: 191, Kana frequency: 14200/u);
    assert.deepEqual([...capsule.querySelectorAll(".gsm-hoshidicts-frequency-value")].map(node => node.title),
      ["191", "Kana frequency: 14200"]);
    assert.ok(
      capsule.compareDocumentPosition(entry.querySelector(".gsm-hoshidicts-ipa-metadata"))
        & capsule.DOCUMENT_POSITION_FOLLOWING,
      "primary metadata precedes the other result metadata"
    );
  }
});

test("live display choices keep frequency and grammar in the primary result and preserve the definition and draft", t => {
  const f = fixture(t);
  const defaults = f.options.normaliseOptions({});
  const capsule = f.render(defaults);
  const entry = capsule.closest(".gsm-hoshidicts-entry");
  const card = f.popup.querySelector(".gsm-hoshidicts-glossary-card");
  f.popup.querySelector(".gsm-hoshidicts-note-button").click();
  const form = f.popup.querySelector("form");
  form.elements.definition.value = "keep my draft";
  f.view.updateDictionaryPresentation({ ...defaults, showFrequencyDictionaryNames: true, hidePopupGrammarTags: false });
  assert.equal(capsule.querySelector(".gsm-hoshidicts-primary-frequencies").textContent, "Jiten191 · 14,200㋕");
  assert.equal(capsule.querySelector(".gsm-hoshidicts-primary-grammar")?.textContent, "-た-ますv1");
  f.view.updateDictionaryPresentation(defaults);
  assert.equal(capsule.textContent, "191 · 14,200㋕");
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-primary-grammar"), null);
  assert.equal(capsule.closest(".gsm-hoshidicts-entry"), entry);
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-glossary-card"), card);
  assert.equal(f.popup.querySelector("form"), form);
  assert.equal(form.elements.definition.value, "keep my draft");
});

// A hidden tag's markup with `hidden` removed, to compare it with the tag that
// averages-off renders.
function unhiddenHTML(tag) {
  const clone = tag.cloneNode(true);
  clone.hidden = false;
  return clone.outerHTML;
}

test("harmonic averages use concise typed labels and keep each dictionary's tag hidden in the DOM", t => {
  const f = fixture(t);
  const defaults = f.options.normaliseOptions({});
  const result = { ...RESULT, term: { ...RESULT.term, frequencies: [
    { dictionary: "RankDict", frequencies: [{ value: 142, displayValue: "142" }] },
    { dictionary: "CountDict", frequencies: [{ value: 12400, displayValue: "12400" }] },
  ] } };
  const options = {
    ...defaults,
    showFrequencyDictionaryNames: true,
    dictionaryPresentation: [
      { title: "RankDict", frequencyMode: "rank-based" },
      { title: "CountDict", frequencyMode: "occurrence-based" },
    ],
  };
  const individual = [...f.render(options, result).querySelectorAll(".gsm-hoshidicts-tag-frequency")]
    .map(tag => tag.outerHTML);
  const capsule = f.render({ ...options, averageFrequency: true }, result);
  const tags = [...capsule.querySelectorAll(".gsm-hoshidicts-tag-frequency")];
  const visible = tags.filter(tag => !tag.hidden);
  assert.deepEqual(visible.map(tag => tag.querySelector(".gsm-hoshidicts-frequency-source").textContent),
    ["Avg rank", "Avg count"]);
  assert.deepEqual(visible.map(tag => tag.title), ["Rank average", "Occurrence average"]);
  assert.deepEqual(visible.map(tag => tag.dataset.frequencyAverage), ["rank-based", "occurrence-based"]);
  assert.equal(visible.map(tag => tag.textContent).join(""), "Avg rank142Avg count12400");
  // The averages-off tags follow the aggregates, unchanged apart from hidden.
  assert.deepEqual(tags.slice(visible.length).map(unhiddenHTML), individual);
  assert.equal(capsule.querySelector(".gsm-hoshidicts-primary-frequencies").hidden, false);
});

// The Discord report: Jiten declares "rank-based", CC100 declares no mode, and
// the popup showed two averages instead of Yomitan's one.
test("a dictionary without a declared mode joins the rank average, so Jiten and CC100 give one value", t => {
  const f = fixture(t);
  const result = { ...RESULT, term: { ...RESULT.term, frequencies: [
    { dictionary: "Jiten", frequencies: [{ value: 15700, displayValue: "15700" }] },
    { dictionary: "CC100", frequencies: [{ value: 26700, displayValue: "26700" }] },
  ] } };
  const presentation = mode => [{ title: "Jiten", frequencyMode: "rank-based" }, { title: "CC100", frequencyMode: mode }];
  const harmonic = Math.floor(2 / (1 / 15700 + 1 / 26700));
  for (const mode of [undefined, null, "rank-based"]) {
    const capsule = f.render({ ...f.options.normaliseOptions({}), averageFrequency: true, compactFrequencyNumbers: true,
      dictionaryPresentation: presentation(mode) }, result);
    const averages = [...capsule.querySelectorAll("[data-frequency-average]")];
    assert.deepEqual(averages.map(tag => [tag.dataset.frequencyAverage, tag.textContent]),
      [["rank-based", "Avg rank19.8k"]], String(mode));
    assert.equal(averages[0].querySelector("[data-frequency]").dataset.frequency, String(harmonic));
  }
  // A declared occurrence list still gets its own count average.
  const capsule = f.render({ ...f.options.normaliseOptions({}), averageFrequency: true,
    dictionaryPresentation: presentation("occurrence-based") }, result);
  assert.deepEqual([...capsule.querySelectorAll("[data-frequency-average]")]
    .map(tag => [tag.dataset.frequencyAverage, tag.textContent]),
  [["rank-based", "Avg rank15700"], ["occurrence-based", "Avg count26700"]]);
});

test("tags keep dictionary order, so each first value is the one averaged, as in Yomitan", t => {
  const f = fixture(t);
  const rows = (dictionary, ...values) => ({ dictionary, frequencies: values.map(displayValue =>
    ({ value: Number.parseInt(displayValue, 10), displayValue })) });
  const options = { ...f.options.normaliseOptions({}), averageFrequency: true, dictionaryPresentation:
    ["F Filler", "Jiten", "JPDBv2㋕"].map(title => ({ title, frequencyMode: "rank-based" })) };
  const render = frequencies => {
    const capsule = f.render(options, { ...RESULT, term: { ...RESULT.term, frequencies } });
    return [capsule.querySelector("[data-frequency-average]").textContent,
      [...capsule.querySelectorAll(".gsm-hoshidicts-tag-frequency[hidden] .gsm-hoshidicts-frequency-values")]
        .map(node => node.textContent)];
  };
  // 平仮名 in the #421 screenshot; Yomitan 67db60d's Average is also 24795.
  assert.deepEqual(render([rows("F Filler", "18545", "18727"), rows("Jiten", "27930㋕", "39779"),
    rows("JPDBv2㋕", "31989㋕", "45254")]),
  ["Avg rank24795", ["18545 · 18727", "27930㋕ · 39779", "31989㋕ · 45254"]]);
  // 読む: Jiten 26-09-30 and JPDB v2.2 Kana store the plain rank first; Yomitan's Average is 372.
  assert.deepEqual(render([rows("Jiten", "462", "24459㋕"), rows("JPDBv2㋕", "312", "19896㋕")]),
    ["Avg rank372", ["462 · 24459㋕", "312 · 19896㋕"]]);
});

// Yomitan's getFrequencyNumbers and getFrequencyHarmonic (anki-note-data-creator.js
// :178-225 at yomidevs/yomitan@d3c54c1), the numbers these averages must match.
test("averages read each dictionary's first value as Yomitan does, over one, two or three dictionaries", t => {
  const f = fixture(t);
  const average = (frequencies, presentation = frequencies.map(({ dictionary }) => ({ title: dictionary }))) => {
    const capsule = f.render({ ...f.options.normaliseOptions({}), averageFrequency: true,
      dictionaryPresentation: presentation }, { ...RESULT, term: { ...RESULT.term, frequencies } });
    return [...capsule.querySelectorAll("[data-frequency-average]")].map(tag => tag.textContent);
  };
  const group = (dictionary, ...frequencies) => ({ dictionary, frequencies });
  const jiten = group("Jiten", { value: 462, displayValue: "462" }, { value: 24459, displayValue: "24459㋕" });
  const jpdb = group("JPDB", { value: 312, displayValue: "312, 19896㋕" });
  const bccwj = group("BCCWJ", { value: 292, displayValue: "292" });
  assert.deepEqual(average([jiten]), ["Avg rank462"]);
  assert.deepEqual(average([jiten, jpdb]), [`Avg rank${Math.floor(2 / (1 / 462 + 1 / 312))}`]);
  assert.deepEqual(average([jiten, jpdb, bccwj]), [`Avg rank${Math.floor(3 / (1 / 462 + 1 / 312 + 1 / 292))}`]);
  // A display value's leading digits are the number, as Yomitan reads them;
  // the value is used only when they are not a positive number.
  assert.deepEqual(average([group("Text", { value: 0, displayValue: "999 (rare)" })]), ["Avg rank999"]);
  assert.deepEqual(average([group("Text", { value: 5, displayValue: "unranked" })]), ["Avg rank5"]);
  // Only a dictionary's first value counts: one whose first value is unusable
  // adds nothing, even with a usable second value.
  assert.deepEqual(average([group("Unranked", { value: 0, displayValue: "-" }, { value: 70, displayValue: "70" }),
    group("Ranked", { value: 30, displayValue: "30" })]), ["Avg rank30"]);
  assert.deepEqual(average([group("Unranked", { value: 0, displayValue: "-" })]), []);
});

// A mode that is neither of Yomitan's (its index schema refuses "rank") counts
// as no mode: the list joins Avg rank, as it joins the card's
// {frequency-harmonic-rank}, and its value does not vanish with averages on.
test("a dictionary declaring neither of Yomitan's modes averages as a list without a mode, as on the card", t => {
  const f = fixture(t);
  const result = { ...RESULT, term: { ...RESULT.term, frequencies: [
    { dictionary: "Jiten", frequencies: [{ value: 15700, displayValue: "15700" }] },
    { dictionary: "Odd", frequencies: [{ value: 800, displayValue: "800" }] },
  ] } };
  const capsule = f.render({ ...f.options.normaliseOptions({}), averageFrequency: true, dictionaryPresentation:
    [{ title: "Jiten", frequencyMode: "rank-based" }, { title: "Odd", frequencyMode: "rank" }] }, result);
  assert.deepEqual([...capsule.querySelectorAll("[data-frequency-average]")].map(tag => tag.textContent),
    [`Avg rank${Math.floor(2 / (1 / 15700 + 1 / 800))}`]);
});

test("averages can keep each dictionary's tag shown after them, live", t => {
  const f = fixture(t);
  const result = { ...RESULT, term: { ...RESULT.term, frequencies: [
    { dictionary: "Jiten", frequencies: [{ value: 15700, displayValue: "15700" }] },
    { dictionary: "CC100", frequencies: [{ value: 26700, displayValue: "26700" }] },
  ] } };
  const options = { ...f.options.normaliseOptions({}), averageFrequency: true, compactFrequencyNumbers: true,
    dictionaryPresentation: [{ title: "Jiten", frequencyMode: "rank-based" }, { title: "CC100" }] };
  const capsule = f.render(options, result);
  const card = f.popup.querySelector(".gsm-hoshidicts-glossary-card");
  const shown = () => [...capsule.querySelectorAll(".gsm-hoshidicts-tag-frequency")]
    .filter(tag => !tag.hidden).map(tag => tag.textContent);
  assert.deepEqual(shown(), ["Avg rank19.8k"]);
  f.view.updateDictionaryPresentation({ ...options, showFrequencyTagsWithAverage: true });
  assert.deepEqual(shown(), ["Avg rank19.8k", "15.7k", "26.7k"]);
  f.view.updateDictionaryPresentation({ ...options, showFrequencyTagsWithAverage: true, averageFrequency: false });
  assert.deepEqual(shown(), ["15.7k", "26.7k"], "without averages the switch changes nothing");
  f.view.updateDictionaryPresentation(options);
  assert.deepEqual(shown(), ["Avg rank19.8k"]);
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-glossary-card"), card);
});

test("every supplied frequency dictionary keeps its tag in the first and later entries, in any order (#505)", t => {
  const f = fixture(t);
  // monogatari's row for 答案, as the #427 archive stores it, after enough
  // other sources to pass the twelve-tag metadata display budget.
  const monogatari = { dictionary: "monogatari", frequencies: [{ value: 13337, displayValue: "13337/37459" }] };
  const sources = count => [...Array.from({ length: count - 1 }, (_, index) => ({ dictionary: `Rank ${index + 1}`,
    frequencies: [{ value: 100 * (index + 1), displayValue: String(100 * (index + 1)) }] })), monogatari];
  for (const frequencies of [sources(13), sources(20), sources(60), sources(13).toReversed()]) {
    const titles = frequencies.map(({ dictionary }) => dictionary);
    const first = { ...RESULT, term: { ...RESULT.term, frequencies } };
    const second = { ...first, term: { ...first.term, expression: "食う", reading: "くう" } };
    // Every value is a rank, so the one average is their harmonic mean.
    const average = Math.floor(frequencies.length
      / frequencies.reduce((sum, group) => sum + 1 / group.frequencies[0].value, 0));
    for (const averageFrequency of [false, true]) {
      f.view.renderResults([first, second], f.candidate, { ...f.options.normaliseOptions({}), averageFrequency,
        dictionaryPresentation: titles.map(title => ({ title, frequencyMode: "rank-based" })), expandAll: true });
      const [primary, later] = f.popup.querySelectorAll(".gsm-hoshidicts-entry");
      for (const container of [primary.querySelector(".gsm-hoshidicts-primary-frequencies"),
        later.querySelector(".gsm-hoshidicts-frequency-metadata")]) {
        const tags = [...container.querySelectorAll(".gsm-hoshidicts-tag-frequency:not([data-frequency-average])")];
        assert.deepEqual(tags.map(tag => tag.dataset.dictionary), titles);
        assert.equal(tags.find(tag => tag.dataset.dictionary === "monogatari").textContent, "13337/37459");
        // Averaging hides the individual tags but keeps every one in the DOM.
        assert.deepEqual(tags.map(tag => tag.hidden), titles.map(() => averageFrequency));
        assert.deepEqual([...container.querySelectorAll("[data-frequency-average] .gsm-hoshidicts-frequency-value")]
          .map(node => node.textContent), averageFrequency ? [String(average)] : []);
      }
    }
  }
});

test("averaged hidden tags leave every pitch badge, hide all-hidden groups and follow live toggles and aliases", t => {
  const f = fixture(t);
  // Each dictionary its own accent, which Hide repeated pitch accents keeps.
  const pitch = (dictionary, position) => ({ dictionary, pitches: [{ position, pattern: "", nasal: [], devoice: [] }],
    transcriptions: [] });
  const sources = Array.from({ length: 10 }, (_, index) => `Rank ${index + 1}`);
  const second = { ...RESULT, term: { ...RESULT.term, expression: "食う", reading: "くう",
    frequencies: sources.map((dictionary, index) => ({ dictionary,
      frequencies: [{ value: 100 * (index + 1), displayValue: String(100 * (index + 1)) }] })),
    pitches: ["NHK", "Daijirin", "Shinmeikai"].map((dictionary, index) => pitch(dictionary, index)) } };
  const presentation = sources.map(title => ({ title, frequencyMode: "rank-based" }));
  const options = { ...f.options.normaliseOptions({}), showFrequencyDictionaryNames: true,
    dictionaryPresentation: presentation, expandAll: true };
  f.view.renderResults([RESULT, second], f.candidate, options);
  const entry = () => f.popup.querySelectorAll(".gsm-hoshidicts-entry")[1];
  const row = () => entry().querySelector(".gsm-hoshidicts-frequency-metadata");
  const pitchBadges = () => [...entry().querySelectorAll(".gsm-hoshidicts-tag-pitch")];
  const badges = pitchBadges();
  const sameBadges = () => pitchBadges().length === 3 && pitchBadges().every((badge, index) => badge === badges[index]);
  const individual = [...row().children].map(tag => tag.outerHTML);
  assert.equal(individual.length, 10);
  assert.equal(badges.length, 3, "ten frequency tags leave every pitch badge (#607)");
  f.view.updateDictionaryPresentation({ ...options, averageFrequency: true });
  assert.equal(row().hidden, false);
  assert.deepEqual([...row().children].map(tag => [tag.dataset.dictionary, tag.hidden]),
    [["Rank average", false], ...sources.map(source => [source, true])]);
  assert.deepEqual([...row().children].slice(1).map(unhiddenHTML), individual);
  assert.ok(sameBadges(), "averaging leaves the pitch badges in place");
  // An alias rename relabels the hidden source, not the average's unit.
  f.view.updateDictionaryPresentation({ ...options, averageFrequency: true,
    dictionaryPresentation: [{ ...presentation[0], displayName: "Renamed" }, ...presentation.slice(1)] });
  assert.deepEqual([...row().querySelectorAll(".gsm-hoshidicts-frequency-source")].slice(0, 2)
    .map(node => node.textContent), ["Avg rank", "Renamed"]);
  f.view.updateDictionaryPresentation({ ...options, averageFrequency: false });
  assert.deepEqual([...row().children].map(tag => tag.outerHTML), individual);
  assert.ok(sameBadges());

  // With no value to average, only hidden tags remain: the row, the frequency
  // group and, unless grammar is shown, the capsule are hidden too.
  const unusable = { dictionary: "Rank 1", frequencies: [{ value: 0, displayValue: "unranked" }] };
  const withUnusable = result => ({ ...result, term: { ...result.term, frequencies: [unusable] } });
  for (const hidePopupGrammarTags of [true, false]) {
    f.view.renderResults([withUnusable(RESULT), withUnusable(second)], f.candidate,
      { ...options, averageFrequency: true, hidePopupGrammarTags });
    const capsule = f.popup.querySelector(".gsm-hoshidicts-primary-metadata-capsule");
    assert.deepEqual([...capsule.querySelectorAll(".gsm-hoshidicts-tag-frequency")].map(tag => tag.hidden), [true]);
    assert.equal(capsule.querySelector(".gsm-hoshidicts-primary-frequencies").hidden, true);
    assert.equal(capsule.hidden, hidePopupGrammarTags);
    assert.deepEqual([...row().children].map(tag => tag.hidden), [true]);
    assert.equal(row().hidden, true);
  }
});

test("opt-in grammar stays visible without frequency or dictionary tabs and hides again when disabled", t => {
  const f = fixture(t);
  const defaults = f.options.normaliseOptions({});
  const result = { ...RESULT, term: { ...RESULT.term, glossaries: [], frequencies: [] } };
  const capsule = f.render({ ...defaults, hidePopupGrammarTags: false }, result);
  assert.equal(capsule.hidden, false);
  assert.ok(capsule.closest(".gsm-hoshidicts-entry"));
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-metadata-strip"), null);
  assert.equal(capsule.querySelector(".gsm-hoshidicts-primary-grammar")?.textContent, "-た-ますv1");
  f.view.updateDictionaryPresentation(defaults);
  assert.equal(capsule.hidden, true);
});

test("the lower metadata strip exists only for dictionary tabs", t => {
  const f = fixture(t);
  const result = { ...RESULT, term: { ...RESULT.term, glossaries: [
    ...RESULT.term.glossaries,
    { dictionary: "Second dictionary", glossary: JSON.stringify(["another meaning"]), termTags: "" },
  ] } };
  const capsule = f.render({
    ...f.options.normaliseOptions({}),
    dictionaryPresentation: [
      { title: "Jitendex", favorite: true },
      { title: "Second dictionary", favorite: true },
    ],
  }, result);
  const strip = f.popup.querySelector(".gsm-hoshidicts-metadata-strip");
  assert.ok(strip);
  assert.equal(strip.children.length, 1);
  assert.ok(strip.firstElementChild.classList.contains("gsm-hoshidicts-tab-list"));
  assert.equal(strip.contains(capsule), false);
  assert.ok(capsule.closest(".gsm-hoshidicts-entry"));
});

test("frequency values stay as each dictionary shows them unless abbreviation is switched on, live", t => {
  const f = fixture(t);
  const defaults = f.options.normaliseOptions({});
  const result = { ...RESULT, term: { ...RESULT.term, frequencies: [...RESULT.term.frequencies,
    { dictionary: "NWJC", frequencies: [{ value: 51499, displayValue: "51499" }] },
    { dictionary: "Grouped", frequencies: [{ value: 51499, displayValue: "51,499" }] },
    { dictionary: "Kanji numerals", frequencies: [{ value: 50000, displayValue: "5万" }] },
  ] } };
  const capsule = f.render(defaults, result);
  const card = f.popup.querySelector(".gsm-hoshidicts-glossary-card");
  f.popup.querySelector(".gsm-hoshidicts-note-button").click();
  const form = f.popup.querySelector("form");
  form.elements.definition.value = "keep my draft";
  const values = () => [...capsule.querySelectorAll(".gsm-hoshidicts-frequency-values")].map(node => node.textContent);
  const nwjc = () => capsule.querySelector('[data-dictionary="NWJC"] .gsm-hoshidicts-frequency-value');
  const full = ["191 · 14,200㋕", "51499", "51,499", "5万"];
  assert.deepEqual(values(), full);
  f.view.updateDictionaryPresentation({ ...defaults, showFrequencyDictionaryNames: true });
  assert.deepEqual(values(), full);
  f.view.updateDictionaryPresentation({ ...defaults, showFrequencyDictionaryNames: true, compactFrequencyNumbers: true });
  assert.deepEqual(values(), ["191 · 14.2k㋕", "51.5k", "51.5k", "5万"]);
  assert.equal(nwjc().title, "51499");
  assert.equal(nwjc().dataset.frequency, "51499");
  f.view.updateDictionaryPresentation({ ...defaults, compactFrequencyNumbers: true });
  assert.deepEqual(values(), ["191 · 14.2k㋕", "51.5k", "51.5k", "50k"]);
  f.view.updateDictionaryPresentation(defaults);
  assert.deepEqual(values(), full);
  assert.equal(nwjc().title, "51499");
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-glossary-card"), card);
  assert.equal(f.popup.querySelector("form"), form);
  assert.equal(form.elements.definition.value, "keep my draft");
});

// JPDB v2.2 Kana Display Only writes the word's rank and its kana form's rank in
// one display value, e.g. 読む's {value: 312, displayValue: "312, 19896㋕"}: the
// value is the word's rank, and the ㋕ belongs to the second number only.
test("a display value with the kana rank after the word's own is not a kana frequency", t => {
  const f = fixture(t);
  const defaults = f.options.normaliseOptions({});
  const result = { ...RESULT, term: { ...RESULT.term, frequencies: [
    { dictionary: "JPDBv2㋕", frequencies: [{ value: 312, displayValue: "312, 19896㋕" }] },
    { dictionary: "Jiten", frequencies: [{ value: 459, displayValue: "459" }, { value: 25754, displayValue: "25754㋕" }] },
  ] } };
  const capsule = f.render(defaults, result);
  const values = () => [...capsule.querySelectorAll(".gsm-hoshidicts-frequency-value")]
    .map(node => [node.textContent, node.title]);
  assert.deepEqual(values(), [["312, 19896㋕", "312 (312, 19896㋕)"], ["459", "459"],
    ["25754㋕", "Kana frequency: 25754"]]);
  // Abbreviating without names shows each value's own number, so the word's
  // 312 no longer takes the second number's ㋕.
  f.view.updateDictionaryPresentation({ ...defaults, compactFrequencyNumbers: true });
  assert.deepEqual(values().map(([text]) => text), ["312", "459", "25.8k㋕"]);
  f.view.updateDictionaryPresentation({ ...defaults, compactFrequencyNumbers: true, showFrequencyDictionaryNames: true });
  assert.deepEqual(values().map(([text]) => text), ["312, 19896㋕", "459", "25.8k㋕"]);
});

test("abbreviated frequency numbers pick the unit after rounding", t => {
  const { api } = fixture(t);
  assert.deepEqual([999, 1000, 51499, 99950, 999949, 999950, 1234567, 999950000].map(api.formatCompactFrequencyNumber),
    ["999", "1k", "51.5k", "100k", "999.9k", "1m", "1.2m", "1b"]);
});

test("a kanji view shows its kanji frequencies beside the glyph and follows live display choices (#512)", t => {
  const f = fixture(t);
  const defaults = f.options.normaliseOptions({});
  const kanji = { character: "日", entries: [{ dictionary: "KANJIDIC", onyomi: "ニチ", kunyomi: "ひ", tags: "",
    definitions: ["day"], stats: [] }], frequencies: [
    { dictionary: "Aozora Bunko", frequencies: [{ value: 4, displayValue: "4 (12732)" }] },
    { dictionary: "JPDB Kanji", frequencies: [{ value: 6, displayValue: "6" }] },
  ] };
  f.view.renderKanji(kanji, f.candidate, defaults);
  const capsule = f.popup.querySelector(".gsm-hoshidicts-kanji-navigation > .gsm-hoshidicts-kanji-frequencies");
  assert.ok(capsule, "the frequencies sit in the kanji header");
  assert.equal(capsule.hidden, false);
  assert.deepEqual([...capsule.querySelectorAll(".gsm-hoshidicts-tag-frequency")].map(tag => tag.dataset.dictionary),
    ["Aozora Bunko", "JPDB Kanji"]);
  assert.equal(capsule.textContent, "4 (12732)6");
  f.view.updateDictionaryPresentation({ ...defaults, showFrequencyDictionaryNames: true });
  assert.equal(capsule.textContent, "Aozora Bunko4 (12732)JPDB Kanji6");

  f.view.renderKanji({ ...kanji, frequencies: [] }, f.candidate, defaults);
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-kanji-frequencies").hidden, true);
  f.view.renderKanji({ character: "日", entries: kanji.entries }, f.candidate, defaults);
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-kanji-frequencies").hidden, true,
    "a reply without frequencies renders as before");
});
