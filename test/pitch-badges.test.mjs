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

const entry = (position, pattern = "", nasal = [], devoice = []) => ({ position, pattern, nasal, devoice });
const pitch = (dictionary, ...pitches) => ({ dictionary, pitches: pitches.map(value =>
  typeof value === "object" ? value : entry(value)), transcriptions: [] });
const result = (expression, reading, pitches, rules = "") => ({ matched: expression, deinflected: expression, trace: [],
  term: { expression, reading, rules, frequencies: [], pitches,
    glossaries: [{ dictionary: "Jitendex", glossary: JSON.stringify(["gloss"]), termTags: "" }] } });
const RESULT = result("昭和", "しょうわ", [pitch("NHK", 0), pitch("Daijirin", 1)]);

function fixture(t) {
  const dom = new JSDOM('<p>昭和の映画</p><div id="popup"></div>',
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
    appendTextOnlyGlossary: HDGlossary.appendTextOnlyGlossary,
    parseTagList: HDGlossary.parseTagList,
    createPronunciationPitchAccent: HDGlossary.createPronunciationPitchAccent,
    positionPopup() {},
  });
  const source = document.querySelector("p");
  const candidate = { anchor: source, query: "昭和", sentence: source.textContent, sourceElements: [source], matchOffset: 0 };
  t.after(() => { view.destroy(); window.close(); });
  return { popup, view, render: (value = RESULT, options = {}) => {
    view.renderResults([value].flat(), candidate, { ...HDReaderOptions.normaliseOptions({}), ...options });
    return [...popup.querySelectorAll(".pronunciation-group")];
  } };
}

const levels = pronunciation => [...pronunciation.querySelectorAll(".pronunciation-mora")]
  .map(mora => `${mora.textContent}:${mora.dataset.pitch}>${mora.dataset.pitchNext}`);
const representations = pronunciation => [...pronunciation.querySelector(".pronunciation-representation-list").children]
  .map(node => node.className);

test("each pitch dictionary is a Yomitan pronunciation group named by its dictionary tag", t => {
  const f = fixture(t);
  const groups = f.render();
  assert.deepEqual(groups.map(group => group.dataset.dictionary), ["NHK", "Daijirin"]);
  groups.forEach((group, index) => {
    const tag = group.querySelector(".pronunciation-group-tag-list > .tag");
    assert.equal(tag.dataset.category, "pronunciation-dictionary");
    assert.equal(tag.dataset.details, group.dataset.dictionary);
    assert.equal(tag.textContent, group.dataset.dictionary);
    const [pronunciation] = group.querySelectorAll(".pronunciation-list > .pronunciation");
    assert.equal(pronunciation.dataset.pronunciationType, "pitch-accent");
    assert.equal(pronunciation.dataset.pitchAccentDownstepPosition, String(index));
    // Yomitan's defaults: text and [n] notation on, graph off.
    assert.deepEqual(representations(pronunciation),
      ["pronunciation-text-container", "pronunciation-downstep-notation-container"]);
    assert.equal(pronunciation.querySelector(".pronunciation-text-container").lang, "ja");
    assert.equal(pronunciation.querySelector(".pronunciation-downstep-notation").textContent, `[${index}]`);
    assert.equal(pronunciation.title, `${group.dataset.dictionary}: しょうわ [${index}]`);
    assert.equal(pronunciation.getAttribute("aria-label"), pronunciation.title);
  });
  assert.deepEqual(levels(groups[0].querySelector(".pronunciation")),
    ["しょ:low>high", "う:high>high", "わ:high>high"]);
  assert.deepEqual(levels(groups[1].querySelector(".pronunciation")),
    ["しょ:high>low", "う:low>low", "わ:low>low"]);
});

test("every entry shows every pitch accent, however many frequency tags come first (#607)", t => {
  const f = fixture(t);
  // A lookup of 非常に returns 非常 as a later entry. Every frequency list ranks
  // both, and 非常 has more accents than the twelve-tag metadata display budget.
  const frequencies = count => Array.from({ length: count }, (_, index) => ({ dictionary: `Rank ${index + 1}`,
    frequencies: [{ value: index + 1, displayValue: String(index + 1) }] }));
  const dictionaries = Array.from({ length: 7 }, (_, index) => `Pitch ${index + 1}`);
  const word = result("非常", "ひじょう", dictionaries.map(dictionary => pitch(dictionary, 0, 1)));
  const phrase = result("非常に", "ひじょうに", [pitch("Pitch 1", 0)]);
  const shown = parent => [...parent.querySelectorAll(".pronunciation-group")].map(group => [group.dataset.dictionary,
    ...[...group.querySelectorAll(".pronunciation-downstep-notation")].map(notation => notation.textContent)]);
  const expected = dictionaries.map(dictionary => [dictionary, "[0]", "[1]"]);
  for (const count of [0, 12, 20]) {
    const ranked = value => ({ ...value, term: { ...value.term, frequencies: frequencies(count) } });
    for (const averageFrequency of [false, true]) {
      // Every dictionary's own accents, with Hide repeated pitch accents off.
      const options = { averageFrequency, expandAll: true, deduplicatePitchAccents: false };
      const what = `${count} frequency lists, average ${averageFrequency}`;
      f.render([ranked(phrase), ranked(word)], options);
      const [first, later] = f.popup.querySelectorAll(".gsm-hoshidicts-entry");
      assert.equal(later.querySelectorAll(".gsm-hoshidicts-frequency-metadata"
        + " .gsm-hoshidicts-tag-frequency:not([data-frequency-average])").length, count, what);
      assert.deepEqual(shown(first), [["Pitch 1", "[0]"]], what);
      assert.deepEqual(shown(later), expected, `later 非常, ${what}`);
      // Looked up on its own, 非常 is the first entry and shows the same.
      f.render(ranked(word), options);
      assert.deepEqual(shown(f.popup), expected, `first 非常, ${what}`);
    }
  }
  // Without a budget, a dictionary that lists one accent twice still draws it once.
  f.render(result("非常", "ひじょう", [pitch("Pitch 1", 0, 0, 1)]), { deduplicatePitchAccents: false });
  assert.deepEqual(shown(f.popup), [["Pitch 1", "[0]", "[1]"]]);
});

test("a dictionary's accents share one group and a string pattern reads as its downstep", t => {
  const f = fixture(t);
  // hoshidicts hands Yomitan's "LHL" over as { position: 0, pattern: "LHL" }.
  // Hide repeated pitch accents would show its [2] once.
  const [group] = f.render(result("橋", "はし", [pitch("Kanjium", entry(0, "LHL"), 2, 0)]),
    { deduplicatePitchAccents: false });
  const pronunciations = [...group.querySelectorAll(".pronunciation")];
  assert.equal(group.querySelector(".pronunciation-list").dataset.count, "3");
  assert.deepEqual(pronunciations.map(node => node.querySelector(".pronunciation-downstep-notation").textContent),
    ["[2]", "[2]", "[0]"]);
  assert.deepEqual(levels(pronunciations[0]), ["は:low>high", "し:high>low"]);
  assert.deepEqual(levels(pronunciations[0]), levels(pronunciations[1]));
  assert.equal(pronunciations[0].title, "Kanjium: はし [2]");
  // The headword's pitch reads the same pattern: a drop after し, not heiban.
  const reading = f.popup.querySelector(".gsm-hoshidicts-pitch-reading");
  assert.equal(reading.dataset.pitchPosition, "2");
  assert.deepEqual([...f.popup.querySelectorAll(".gsm-hoshidicts-expression .gsm-hoshidicts-pitch-mora")]
    .map(mora => `${mora.dataset.pitchLevel}:${mora.dataset.pitchTransition ?? ""}`), ["low:rise", "high:drop"]);
});

test("an accent-phrase pattern numbers each phrase and draws no drop at a phrase ending in - (#810)", t => {
  const f = fixture(t);
  const render = (expression, reading, pattern) => f.render(result(expression, reading,
    [pitch("NHK", entry(0, pattern))]), { showPitchAccentGraph: true })[0].querySelector(".pronunciation");
  const notation = node => node.querySelector(".pronunciation-downstep-notation").textContent;
  const line = node => [...node.querySelectorAll(".pronunciation-graph-line")].map(path => path.getAttribute("d"));
  // 月雪花 ツキ・ユキ・ハナ: each phrase drops after its second mora.
  const tsuki = render("月雪花", "つきゆきはな", "LH.LH.LH");
  assert.equal(notation(tsuki), "[2]-[2]-[2]");
  assert.equal(tsuki.title, "NHK: つきゆきはな [2]-[2]-[2]");
  assert.deepEqual(levels(tsuki), ["つ:low>high", "き:high>low", "ゆ:low>high", "き:high>low", "は:low>high",
    "な:high>low"]);
  assert.deepEqual([...tsuki.querySelectorAll("[data-accent-phrase-start]")].map(mora => mora.dataset.position),
    ["2", "4"]);
  assert.deepEqual(line(tsuki), ["M25 75 L75 25", "M125 75 L175 25", "M225 75 L275 25"]);
  // いの一番 イノ・イチバン [1]-[2].
  assert.equal(notation(render("いの一番", "いのいちばん", "HL.LHLL")), "[1]-[2]");
  // 千載一遇 センザイ・イチグー [0]-[0]: no downstep at the phrase boundary or after.
  const senzai = render("千載一遇", "せんざいいちぐう", "LHHH-.LHHH-");
  assert.equal(notation(senzai), "[0]-[0]");
  assert.deepEqual(levels(senzai).slice(2, 5), ["ざ:high>high", "い:high>high", "い:low>high"]);
  assert.equal(levels(senzai).at(-1), "う:high>high");
  assert.equal(senzai.querySelectorAll(".pronunciation-graph-dot-downstep1").length, 0);
  // A pattern longer than the kana starts no line past them.
  assert.deepEqual(line(render("月", "つき", "LH.LH")), ["M25 75 L75 25"]);
  // One phrase ending in - is heiban.
  render("自然", "しぜん", "LHH-");
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-expression").dataset.pitchCategory, "heiban");
});

test("the pitch text writes ・ at each accent-phrase boundary without counting it as a mora (#840)", t => {
  const f = fixture(t);
  const render = (expression, reading, pattern) => f.render(result(expression, reading,
    [pitch("NHK", entry(0, pattern))]), { showPitchAccentGraph: true })[0].querySelector(".pronunciation");
  const text = node => node.querySelector(".pronunciation-text").textContent;
  // 半永久的 ハン・エイキューテキ [1]-[0].
  const han = render("半永久的", "はんえいきゅうてき", "HL.LHHHHH-");
  assert.equal(text(han), "はん・えいきゅうてき");
  assert.equal(han.querySelector(".pronunciation-accent-phrase-separator").nextElementSibling.dataset.position, "2");
  assert.deepEqual(levels(han).slice(0, 3), ["は:high>low", "ん:low>low", "え:low>high"]);
  assert.equal(han.querySelectorAll(".pronunciation-graph-dot, .pronunciation-graph-dot-downstep1").length, 8);
  assert.equal(han.title, "NHK: はんえいきゅうてき [1]-[0]", "the label keeps the reading");
  assert.equal(text(render("月雪花", "つきゆきはな", "LH.LH.LH")), "つき・ゆき・はな");
  assert.equal(text(render("千載一遇", "せんざいいちぐう", "LHHH-.LHHH- センザイイチグー")), "センザイ・イチグー");
  // One phrase has no boundary to mark.
  assert.equal(text(render("橋", "はし", "LHL")), "はし");
});

test("a position followed by kana shows that pronunciation in the pitch list and keeps the label's reading (#810)", t => {
  const f = fixture(t);
  const render = (expression, reading, pattern, options) => f.render(result(expression, reading,
    [pitch("NHK", entry(0, pattern))]), options)[0].querySelector(".pronunciation");
  const kana = node => [...node.querySelectorAll(".pronunciation-mora")].map(mora => mora.textContent).join("");
  const notation = node => node.querySelector(".pronunciation-downstep-notation").textContent;
  // 症候群 しょうこうぐん is said ショーコーグン [3].
  const pattern = render("症候群", "しょうこうぐん", "LHHLLL ショーコーグン", { showPitchAccentGraph: true });
  assert.deepEqual(levels(pattern), ["ショ:low>high", "ー:high>high", "コ:high>low", "ー:low>low", "グ:low>low",
    "ン:low>low"]);
  assert.equal(notation(pattern), "[3]");
  assert.equal(pattern.dataset.pitchAccentDownstepPosition, "LHHLLL");
  assert.equal(pattern.dataset.pitchCategory, "nakadaka");
  assert.equal(pattern.title, "NHK: しょうこうぐん [3]", "the label keeps the reading");
  assert.equal(pattern.querySelectorAll(".pronunciation-graph-dot, .pronunciation-graph-dot-downstep1").length, 6);
  // A downstep number takes a pronunciation the same way.
  const number = render("症候群", "しょうこうぐん", "3 ショーコーグン");
  assert.deepEqual(levels(number), levels(pattern));
  assert.equal(number.dataset.pitchAccentDownstepPosition, "3");
  // So does an accent-phrase pattern.
  const phrases = render("千載一遇", "せんざいいちぐう", "LHHH-.LHHH- センザイイチグー");
  assert.equal(kana(phrases), "センザイイチグー");
  assert.equal(notation(phrases), "[0]-[0]");
  // Without kana the list shows the reading, as before.
  assert.equal(kana(render("症候群", "しょうこうぐん", "LHHLLL")), "しょうこうぐん");
});

test("the headword's pitch is written as its dictionary writes it, with ・ between accent phrases (#829)", t => {
  const f = fixture(t);
  const expression = () => f.popup.querySelector(".gsm-hoshidicts-expression");
  const reading = () => expression().querySelector(".gsm-hoshidicts-pitch-reading");
  for (const pitchAccentFuriganaStyle of ["contour", "overline"]) {
    const render = (word, kana, ...pitches) => f.render(result(word, kana, pitches), { pitchAccentFuriganaStyle });
    const mora = pitchAccentFuriganaStyle === "overline" ? ".pronunciation-mora" : ".gsm-hoshidicts-pitch-mora";
    // The first dictionary's センセー, not the reading or a later dictionary's; the furigana stays せんせい.
    render("先生", "せんせい", pitch("NHK", entry(0, "3 センセー")), pitch("Daijirin", 3));
    assert.equal(reading().textContent, "センセー");
    assert.equal(reading().title, "NHK · Pitch accent 3");
    assert.equal(expression().querySelector("rt").textContent, "せんせい");
    assert.equal(expression().getAttribute("aria-label"), "先生, せんせい");
    // Its position counts its own morae, here one more than the reading's.
    render("日本", "にほん", pitch("NHK", entry(0, "LHHL ニッポン")), pitch("Daijirin", 2));
    assert.equal(reading().textContent, "ニッポン");
    assert.equal(reading().dataset.pitchDictionary, "NHK");
    // The ・ is not a mora, with the dictionary's kana or the reading's.
    render("千載一遇", "せんざいいちぐう", pitch("NHK", entry(0, "LHHH-.LHHH- センザイイチグー")));
    assert.equal(reading().textContent, "センザイ・イチグー");
    render("半永久的", "はんえいきゅうてき", pitch("NHK", entry(0, "HL.LHHHHH-")));
    assert.equal(reading().textContent, "はん・えいきゅうてき");
    assert.equal(reading().querySelectorAll(mora).length, 8);
    // A kana headword keeps its own spelling, so other kana or a ・ follow it.
    render("ありがとう", "ありがとう", pitch("NHK", entry(0, "LHLLL アリガトー")));
    assert.equal(expression().textContent, "ありがとうアリガトー");
    assert.equal(reading().textContent, "アリガトー");
    render("いただきます", "いただきます", pitch("NHK", entry(0, "LHHH-.HL")));
    assert.equal(expression().textContent, "いただきますいただき・ます");
    // The same kana in the other script say nothing its own don't.
    render("てくてく", "てくてく", pitch("NHK", entry(0, "1 テクテク")));
    assert.equal(expression().textContent, "てくてく");
    assert.equal(expression().querySelectorAll(mora).length, 4);
  }
});

test("a dictionary marks an optional long vowel with (ー), which the pitch list shows as a marked ー (#828)", t => {
  const f = fixture(t);
  const render = (expression, reading, ...patterns) => [...f.render(result(expression, reading,
    [pitch("NHK", ...patterns.map(pattern => entry(0, pattern)))]))[0].querySelectorAll(".pronunciation")];
  const marked = node => [...node.querySelectorAll('.pronunciation-mora[data-optional-long="true"]')]
    .map(mora => mora.dataset.position);
  const [sensei] = render("先生", "せんせい", "3 センセ(ー)");
  assert.deepEqual(levels(sensei), ["セ:low>high", "ン:high>high", "セ:high>low", "ー:low>low"]);
  assert.deepEqual(marked(sensei), ["3"]);
  assert.equal(sensei.querySelectorAll(".pronunciation-optional-long-indicator").length, 1);
  assert.equal(sensei.title, "NHK: せんせい [3]", "the label keeps the reading");
  // Each mark counts morae, not characters, and a plain ー has none.
  assert.deepEqual(marked(render("少年兵制", "しょうねんへいせい", "LHHHHHHH ショーネンヘ(ー)セ(ー)")[0]), ["5", "7"]);
  // えい is left as written where the dictionary does not mark it.
  const [keito] = render("毛糸", "けいと", "LHH");
  assert.equal(keito.querySelector(".pronunciation-text").textContent, "けいと");
  assert.deepEqual(marked(keito), []);
  // Accents that differ only in the mark both show, as with nasal and devoiced morae.
  assert.deepEqual(render("先生", "せんせい", "3 センセ(ー)", "3 センセー").map(marked), [["3"], []]);
  // The headword's pitch has the same mark, after the word or on a kana headword's own ー (#829).
  for (const pitchAccentFuriganaStyle of ["contour", "overline"]) {
    for (const [expression, reading] of [["先生", "せんせい"], ["センセー", "センセー"]]) {
      f.render(result(expression, reading, [pitch("NHK", entry(0, "3 センセ(ー)"))]), { pitchAccentFuriganaStyle });
      const contour = f.popup.querySelector(".gsm-hoshidicts-expression .gsm-hoshidicts-pitch-contour");
      assert.equal(contour.textContent, "センセー");
      assert.deepEqual([...contour.children].map(mora => mora.dataset.optionalLong), [undefined, undefined, undefined, "true"]);
      assert.equal(contour.querySelectorAll(".pronunciation-optional-long-indicator").length, 1);
    }
  }
});

test("the overline reading pitch style draws the headword's pitch with the pronunciation list's Yomitan text", t => {
  const f = fixture(t);
  const [group] = f.render(result("食べる", "たべる", [pitch("NHK", 2)]), { pitchAccentFuriganaStyle: "overline" });
  const expression = f.popup.querySelector(".gsm-hoshidicts-expression");
  const card = f.popup.querySelector(".gsm-hoshidicts-glossary-card");
  // One reading after the headword, whose furigana stays た over 食 (#606).
  const contours = [...expression.querySelectorAll(".gsm-hoshidicts-pitch-contour")];
  assert.deepEqual(contours.map(levels), [["た:low>high", "べ:high>low", "る:low>low"]]);
  assert.deepEqual(levels(contours[0]), levels(group.querySelector(".pronunciation")), "the same levels as the list");
  assert.ok(contours.every(contour => contour.dataset.pitchStyle === "overline"));
  assert.deepEqual([...expression.querySelectorAll("rt")].map(rt => rt.textContent), ["た"]);
  assert.equal(expression.querySelectorAll(".gsm-hoshidicts-pitch-mora").length, 0);
  assert.equal(expression.querySelectorAll(".pronunciation-mora > .pronunciation-mora-line").length, 3);
  const reading = expression.querySelector(".gsm-hoshidicts-pitch-reading");
  assert.equal(reading, contours[0]);
  assert.equal(reading.dataset.pitchPosition, "2");
  assert.equal(reading.dataset.pitchDictionary, "NHK");
  assert.equal(reading.title, "NHK · Pitch accent 2");
  f.view.updateDictionaryPresentation({ pitchAccentFuriganaStyle: "contour" });
  assert.deepEqual([...f.popup.querySelectorAll(".gsm-hoshidicts-expression .gsm-hoshidicts-pitch-mora")]
    .map(mora => `${mora.dataset.pitchLevel}:${mora.dataset.pitchTransition ?? ""}`), ["low:rise", "high:drop", "low:"]);
  assert.ok(card.isConnected && f.popup.querySelector(".gsm-hoshidicts-glossary-card") === card,
    "a style switch keeps the definitions");
});

test("the text, position and graph toggles update an open popup without replacing definitions", t => {
  const f = fixture(t);
  f.render(RESULT);
  const card = f.popup.querySelector(".gsm-hoshidicts-glossary-card");
  const first = () => f.popup.querySelector(".pronunciation");
  f.view.updateDictionaryPresentation({ showPitchAccentGraph: true });
  assert.deepEqual(representations(first()), ["pronunciation-text-container",
    "pronunciation-downstep-notation-container", "pronunciation-graph-container"]);
  const graph = first().querySelector("svg.pronunciation-graph");
  assert.equal(graph.namespaceURI, "http://www.w3.org/2000/svg");
  assert.equal(graph.getAttribute("viewBox"), "0 0 200 100");
  f.view.updateDictionaryPresentation({ showPitchAccentText: false, showPitchAccentPosition: false });
  assert.deepEqual(representations(first()), ["pronunciation-graph-container"]);
  assert.equal(first().title, "NHK: しょうわ [0]", "the label outlives hidden notations");
  assert.ok(card.isConnected && f.popup.querySelector(".gsm-hoshidicts-glossary-card") === card);
});

test("nasal and devoiced morae carry Yomitan's marks", t => {
  const f = fixture(t);
  const [group] = f.render(result("学生", "がくせい", [pitch("NHK", entry(0, "", [1], [2]))]));
  const [nasal, devoiced] = group.querySelectorAll(".pronunciation-mora");
  assert.equal(nasal.dataset.nasal, "true");
  assert.equal(nasal.dataset.originalText, "が");
  assert.equal(nasal.querySelector(".pronunciation-character").textContent, "か");
  assert.ok(nasal.querySelector(".pronunciation-nasal-indicator"));
  assert.equal(devoiced.dataset.devoice, "true");
  assert.ok(devoiced.querySelector(".pronunciation-devoice-indicator"));
});

test("accents that differ only in nasal or devoiced morae are each shown (#841)", t => {
  const f = fixture(t);
  const pattern = "LHLLL ヒゴーホー";
  const [group] = f.render(result("非合法", "ひごうほう", [pitch("NHK", entry(0, pattern), entry(0, pattern, [2]),
    entry(0, pattern, [], [1]), entry(0, pattern))]));
  const accents = [...group.querySelectorAll(".pronunciation")];
  assert.deepEqual(accents.map(accent => [accent.dataset.nasalMoraPosition, accent.dataset.devoiceMoraPosition]),
    [[undefined, undefined], ["2", undefined], [undefined, "1"]]);
});

test("aliases relabel the dictionary tag in place and the names switch hides it live", t => {
  const f = fixture(t);
  const [group] = f.render();
  const tag = group.querySelector(".pronunciation-group-tag-list > .tag");
  const pronunciation = group.querySelector(".pronunciation");
  f.view.updateDictionaryPresentation({ dictionaryPresentation: [{ title: "NHK", displayName: "NHK 日本語発音アクセント辞典" }] });
  assert.ok(pronunciation.isConnected);
  assert.equal(pronunciation.title, "NHK 日本語発音アクセント辞典 (NHK): しょうわ [0]");
  assert.equal(group.querySelector(".pronunciation-group-tag-list > .tag"), tag, "a rename keeps the tag element");
  assert.equal(tag.querySelector(".tag-label-content").textContent, "NHK 日本語発音アクセント辞典");
  const card = f.popup.querySelector(".gsm-hoshidicts-glossary-card");
  const labels = () => [...f.popup.querySelectorAll(".pronunciation-group-tag-list")].map(node => node.textContent);
  f.view.updateDictionaryPresentation({ showPitchAccentDictionaryNames: false });
  assert.deepEqual(labels(), []);
  assert.equal(f.popup.querySelectorAll(".pronunciation").length, 2);
  f.view.updateDictionaryPresentation({ showPitchAccentDictionaryNames: true });
  assert.deepEqual(labels(), ["NHK 日本語発音アクセント辞典", "Daijirin"]);
  assert.ok(card.isConnected && f.popup.querySelector(".gsm-hoshidicts-glossary-card") === card);
});

test("a verb or adjective class makes kifuku only on a headword that ends like that class (#608)", t => {
  const f = fixture(t);
  const groupOf = (expression, reading, value, rules) => {
    f.render(result(expression, reading, [pitch("NHK", value)], rules));
    return [f.popup.querySelector(".gsm-hoshidicts-expression").dataset.pitchCategory,
      f.popup.querySelector(".pronunciation").dataset.pitchCategory];
  };
  // Some dictionaries give nouns and na-adjectives a verb or adjective class:
  // they keep the group their downstep gives. 面倒's reading ends like a godan
  // verb but its headword does not, and a suru noun is not a suru verb.
  for (const rules of ["v1", "v5", "vk", "vs", "vz", "adj-i"]) {
    assert.deepEqual(groupOf("自由", "じゆう", 2, rules), ["nakadaka", "nakadaka"], rules);
  }
  for (const [expression, reading, value, rules, expected] of [
    ["面倒", "めんどう", 3, "v5", "nakadaka"], ["料理", "りょうり", 1, "vs", "atamadaka"],
    ["ダンス", "ダンス", 1, "vs", "atamadaka"], ["静か", "しずか", 1, "adj-i", "atamadaka"],
    // 講談社 日本語大辞典 tags nouns ending in し adj-i, so し is not an ending,
    // and ハッスル (精選版 vs) ends in する only when read as hiragana.
    ["遠回し", "とおまわし", 3, "adj-i n", "nakadaka"], ["ハッスル", "ハッスル", 1, "vs", "atamadaka"],
    // Verbs and i-adjectives stay kifuku, under another verb class too (驚く
    // tagged v1), in katakana, and in classical forms (聞こゆ, サ変, ザ変).
    ["驚く", "おどろく", 3, "v1", "kifuku"], ["来る", "くる", 1, "vk", "kifuku"],
    ["ムカツク", "ムカツク", 3, "v5", "kifuku"], ["聞こゆ", "きこゆ", 2, "v5", "kifuku"],
    ["愛する", "あいする", 3, "vs", "kifuku"], ["期す", "きす", 1, "vs", "kifuku"],
    ["信ずる", "しんずる", 3, "vz", "kifuku"], ["禁ず", "きんず", 1, "vz", "kifuku"],
    ["キツイ", "キツイ", 2, "adj-i", "kifuku"],
  ]) {
    assert.deepEqual(groupOf(expression, reading, value, rules), [expected, expected], expression);
  }
});

test("the headword and each badge carry their pitch accent group, contour or not", t => {
  const f = fixture(t);
  const groupOf = (expression, reading, pitches, rules) => {
    f.render(result(expression, reading, [pitch("NHK", ...pitches)], rules));
    return [f.popup.querySelector(".gsm-hoshidicts-expression").dataset.pitchCategory,
      f.popup.querySelector(".pronunciation").dataset.pitchCategory];
  };
  // jp-mining-note's examples, by Yomitan's getPitchCategory: 道具 and 弱点
  // both drop after the third mora, but 道具 has only three.
  for (const [expression, reading, value, rules, expected] of [
    ["自然", "しぜん", 0, "", "heiban"], ["人生", "じんせい", 1, "", "atamadaka"],
    ["弱点", "じゃくてん", 3, "", "nakadaka"], ["道具", "どうぐ", 3, "", "odaka"],
    ["驚く", "おどろく", 3, "v5", "kifuku"], ["橋", "はし", entry(0, "LHL"), "", "odaka"],
  ]) {
    assert.deepEqual(groupOf(expression, reading, [value], rules), [expected, expected], expression);
  }
  // The headword follows its reading's pitch; each badge keeps its own.
  const badges = () => [...f.popup.querySelectorAll(".pronunciation")].map(node => node.dataset.pitchCategory);
  const headword = () => f.popup.querySelector(".gsm-hoshidicts-expression");
  f.render(RESULT);
  assert.equal(headword().dataset.pitchCategory, "heiban");
  assert.deepEqual(badges(), ["heiban", "atamadaka"]);
  f.render(RESULT, { pitchAccentFuriganaDictionary: "Daijirin" });
  assert.equal(headword().dataset.pitchCategory, "atamadaka");
  // The Overline style's line and hook sit inside the same coloured headword.
  f.render(RESULT, { pitchAccentFuriganaStyle: "overline" });
  assert.ok(headword().querySelector(".pronunciation-mora-line"));
  assert.equal(headword().dataset.pitchCategory, "heiban");
  // Colours do not need the contour, and the dictionary still chooses the group.
  f.render(RESULT, { showPitchAccentFurigana: false });
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-pitch-contour"), null);
  assert.equal(headword().dataset.pitchCategory, "heiban");
  f.view.updateDictionaryPresentation({ showPitchAccentFurigana: false, pitchAccentFuriganaDictionary: "Daijirin" });
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-pitch-contour"), null);
  assert.equal(headword().dataset.pitchCategory, "atamadaka");
  assert.deepEqual(badges(), ["heiban", "atamadaka"]);
  // A headword with no pitch that fits its reading has no group.
  f.render(result("昭和", "しょうわ", [pitch("NHK", 7)]));
  assert.equal(headword().dataset.pitchCategory, undefined);
});

test("a pattern of more than one accent phrase has no pitch accent group (#596)", t => {
  const f = fixture(t);
  const groupOf = (expression, reading, pattern, rules = "") => {
    f.render(result(expression, reading, [pitch("NHK", entry(0, pattern))], rules));
    return [f.popup.querySelector(".gsm-hoshidicts-expression").dataset.pitchCategory,
      f.popup.querySelector(".pronunciation").dataset.pitchCategory];
  };
  // A pitch that rises again after it falls starts another accent phrase, and
  // the pattern does not say where: 二十四時間 に＼じゅう・よじ＼かん (NHK [1・2])
  // and 十人十色 じゅ＼うにん・と＼いろ ([1・1]) are both HLLLHLL, but their
  // second phrases are nakadaka and atamadaka. Also one downstep then a rise
  // (一子相伝 [1・0]), a verb's phrases (我を張る [0・0]), the particle's level
  // (月雪花 [2・2・2]) and a rise in the particle's level alone, which no one
  // phrase gives (昭和 HLLH).
  for (const [expression, reading, pattern, rules] of [
    ["二十四時間", "にじゅうよじかん", "HLLLHLL"], ["十人十色", "じゅうにんといろ", "HLLLHLL"],
    ["一子相伝", "いっしそうでん", "HLLLHHH"], ["我を張る", "がをはる", "LHLH", "v5"],
    ["月雪花", "つきゆきはな", "LHLHLHL"], ["昭和", "しょうわ", "HLLH"],
  ]) {
    assert.deepEqual(groupOf(expression, reading, pattern, rules), [undefined, undefined], expression);
  }
  // The reading still draws that pitch, with both drops.
  f.render(result("二十四時間", "にじゅうよじかん", [pitch("NHK", entry(0, "HLLLHLL"))]));
  assert.equal(f.popup.querySelector(".gsm-hoshidicts-pitch-reading").dataset.pitchPosition, "1,5");
  assert.deepEqual([...f.popup.querySelectorAll(".gsm-hoshidicts-expression .gsm-hoshidicts-pitch-mora")]
    .map(mora => `${mora.dataset.pitchLevel}:${mora.dataset.pitchTransition ?? ""}`),
  ["high:drop", "low:", "low:", "low:rise", "high:drop", "low:", "low:"]);
  // A pattern of one phrase keeps its group, with or without the particle's level.
  for (const [expression, reading, pattern, rules, expected] of [
    ["人生", "じんせい", "HLLL", "", "atamadaka"], ["弱点", "じゃくてん", "LHHL", "", "nakadaka"],
    ["道具", "どうぐ", "LHHL", "", "odaka"], ["自然", "しぜん", "LHHH", "", "heiban"],
    ["驚く", "おどろく", "LHHL", "v5", "kifuku"],
  ]) {
    assert.deepEqual(groupOf(expression, reading, pattern, rules), [expected, expected], expression);
  }
});

test("each accent phrase of a pattern that marks them has its own pitch accent group (#830)", t => {
  const f = fixture(t);
  const group = node => node.dataset.pitchCategory ?? "";
  const headword = () => f.popup.querySelector(".gsm-hoshidicts-expression");
  const badge = () => f.popup.querySelector(".pronunciation");
  const render = (expression, reading, pattern, { rules = "", furigana, ...options } = {}) => {
    const value = result(expression, reading, [pitch("NHK", entry(0, pattern))], rules);
    value.term.furigana = furigana?.map(([text, kana = ""]) => ({ text, reading: kana }));
    f.render(value, { showPitchAccentGraph: true, ...options });
  };
  // Consecutive morae of one group, as "text:group".
  const runs = nodes => [...nodes].reduce((list, node) => {
    const text = [...node.childNodes].filter(child => child.localName !== "rt").map(child => child.textContent).join("");
    if (list.at(-1)?.[1] === group(node)) list.at(-1)[0] += text;
    else list.push([text, group(node)]);
    return list;
  }, []).map(run => run.join(":"));
  const badgeRuns = () => runs(badge().querySelectorAll(".pronunciation-mora"));
  const readingRuns = () => runs(headword().querySelectorAll(".gsm-hoshidicts-pitch-mora, .pronunciation-mora"));
  const headwordRuns = () => runs(headword().querySelectorAll(":scope > :not(.gsm-hoshidicts-pitch-contour)"));

  const han = { furigana: [["半", "はん"], ["永", "えい"], ["久", "きゅう"], ["的", "てき"]] };
  const parts = ["はん:atamadaka", "えいきゅうてき:heiban"];
  for (const pitchAccentFuriganaStyle of ["contour", "overline"]) {
    render("半永久的", "はんえいきゅうてき", "HL.LHHHHH-", { ...han, pitchAccentFuriganaStyle });
    assert.deepEqual([group(headword()), group(badge())], ["", ""]);
    assert.deepEqual(badgeRuns(), parts);
    assert.deepEqual(readingRuns(), parts);
    assert.deepEqual(headwordRuns(), ["半:atamadaka", "永久的:heiban"]);
  }
  // The graph's lines, dots and tail are their phrase's.
  assert.deepEqual([...badge().querySelectorAll(".pronunciation-graph-line")].map(group), ["atamadaka", "heiban"]);
  assert.deepEqual([...badge().querySelectorAll("circle")].map(group),
    [...Array(3).fill("atamadaka"), ...Array(6).fill("heiban")]);
  assert.deepEqual([...badge().querySelectorAll(".pronunciation-graph-line-tail, .pronunciation-graph-triangle")]
    .map(group), ["heiban", "heiban"]);
  // A ruby over both phrases has no one group.
  render("半永久的", "はんえいきゅうてき", "HL.LHHHHH-");
  assert.deepEqual(headwordRuns(), ["半永久的:"]);
  assert.deepEqual(readingRuns(), parts);

  // A verb's last phrase is kifuku unless it is heiban; the ones before it are
  // read as nouns. The headword's own kana follow the phrase they are in.
  const te = { rules: "v5", furigana: [["手", "て"], ["を"], ["打", "う"], ["つ"]] };
  render("手を打つ", "てをうつ", "HL.HL", te);
  assert.deepEqual(badgeRuns(), ["てを:atamadaka", "うつ:kifuku"]);
  assert.deepEqual(headwordRuns(), ["手を:atamadaka", "打つ:kifuku"]);
  render("手を打つ", "てをうつ", "HL.LH-", te);
  assert.deepEqual(badgeRuns(), ["てを:atamadaka", "うつ:heiban"]);
  render("手を打つ", "てをうつ", "HL.HL", { ...te, rules: "" });
  assert.equal(group(badge()), "atamadaka");

  // Phrases that share a group give it to the whole word.
  render("月雪花", "つきゆきはな", "LH.LH.LH");
  assert.deepEqual([group(headword()), group(badge())], ["odaka", "odaka"]);
  assert.equal(f.popup.querySelector("[data-pitch-category] [data-pitch-category]"), null);

  // A kana headword carries them on its own kana, with its pitch drawn or not.
  render("いのいちばん", "いのいちばん", "HL.LHLL");
  assert.deepEqual(readingRuns(), ["いの:atamadaka", "いちばん:nakadaka"]);
  assert.deepEqual(headwordRuns(), ["いの:atamadaka", "いちばん:nakadaka"]);
  render("いのいちばん", "いのいちばん", "HL.LHLL", { showPitchAccentFurigana: false });
  assert.deepEqual(headwordRuns(), ["いの:atamadaka", "いちばん:nakadaka"]);

  // A pronunciation with another number of morae doesn't say which of the
  // furigana each phrase covers (#829).
  render("日本一", "にほんいち", "LHHL.HL ニッポンイチ", { furigana: [["日本", "にほん"], ["一", "いち"]] });
  assert.deepEqual(readingRuns(), ["ニッポン:nakadaka", "イチ:atamadaka"]);
  assert.deepEqual(headwordRuns(), ["日本一:"]);
});

test("a headword spelt in its reading's kana carries its own pitch, and one spelt in kanji needs a reading (#606)", t => {
  const f = fixture(t);
  const expression = () => f.popup.querySelector(".gsm-hoshidicts-expression");
  const morae = node => [...node.querySelectorAll(".gsm-hoshidicts-pitch-mora")]
    .map(mora => `${mora.textContent}:${mora.dataset.pitchLevel}`);
  // てくてく [1]: no furigana and no reading beside it; its own kana are the contour.
  const tekuteku = result("てくてく", "てくてく", [pitch("NHK", 1)]);
  f.render(tekuteku);
  const [contour, ...rest] = expression().children;
  assert.deepEqual(rest, []);
  assert.equal(expression().querySelector("ruby, .gsm-hoshidicts-pitch-reading"), null);
  assert.ok(contour.matches("span.gsm-hoshidicts-pitch-contour"), contour.outerHTML);
  assert.deepEqual(morae(contour), ["て:high", "く:low", "て:low", "く:low"]);
  assert.deepEqual([contour.dataset.pitchPosition, contour.dataset.pitchDictionary, contour.title],
    ["1", "NHK", "NHK · Pitch accent 1"]);
  assert.equal(expression().textContent, "てくてく");
  assert.equal(expression().dataset.pitchCategory, "atamadaka");
  f.render(tekuteku, { pitchAccentFuriganaStyle: "overline" });
  assert.deepEqual(levels(expression()), ["て:high>low", "く:low>low", "て:low>low", "く:low>low"]);
  assert.equal(expression().querySelector(".gsm-hoshidicts-pitch-reading"), null);
  f.render(tekuteku, { showPitchAccentFurigana: false });
  assert.equal(expression().innerHTML, "てくてく");
  // A katakana headword read in hiragana is spelt in its reading's kana too.
  f.render(result("テレビ", "てれび", [pitch("NHK", 1)]));
  assert.equal(expression().querySelector("ruby, .gsm-hoshidicts-pitch-reading"), null);
  assert.deepEqual(morae(expression()), ["テ:high", "レ:low", "ビ:low"]);
  // As Yomitan's data-reading-is-same hides the reading, a kanji headword
  // whose reading is itself has none to carry the pitch, and kanji are not morae.
  f.render(result("昭和", "", [pitch("NHK", 0)]));
  assert.equal(expression().querySelector(".gsm-hoshidicts-pitch-contour, ruby"), null);
  assert.equal(expression().textContent, "昭和");
  assert.equal(expression().querySelectorAll(".gsm-hoshidicts-kanji-link").length, 2);
});

test("Hide repeated pitch accents shows an accent once, under its first dictionary", t => {
  const f = fixture(t);
  // Daijirin's LHH is NHK's [0]; Kanjium only repeats it and has no group.
  const value = result("昭和", "しょうわ", [pitch("NHK", 0), pitch("Daijirin", entry(0, "LHH"), 1),
    pitch("Kanjium", 0)]);
  const shown = groups => groups.map(group => [group.dataset.dictionary,
    [...group.querySelectorAll(".pronunciation-downstep-notation")].map(node => node.textContent)]);
  assert.deepEqual(shown(f.render(value)), [["NHK", ["[0]"]], ["Daijirin", ["[1]"]]]);
  assert.deepEqual(shown(f.render(value, { deduplicatePitchAccents: false })),
    [["NHK", ["[0]"]], ["Daijirin", ["[0]", "[1]"]], ["Kanjium", ["[0]"]]]);
  // NHK's nasal variant is its own (#841); the marks don't make Kanjium's plain [0] new.
  assert.deepEqual(shown(f.render(result("昭和", "しょうわ",
    [pitch("NHK", entry(0, "", [2]), 0), pitch("Kanjium", 0)]))), [["NHK", ["[0]", "[0]"]]]);
});
