// Screenshots and timings for hachidori #830: node shots.mjs <main> <branch> <out dir>
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
const [mainDir, branchDir, out] = process.argv.slice(2);
const require = createRequire(join(branchDir, "test/tooling/package.json"));
const puppeteer = require("puppeteer-core");
const WORDS = [
  { expression: "二十四時間", reading: "にじゅうよじかん", pattern: "HLL.LHLL", gloss: "24 hours; all day long",
    furigana: [["二", "に"], ["十", "じゅう"], ["四", "よ"], ["時", "じ"], ["間", "かん"]] },
  { expression: "半永久的", reading: "はんえいきゅうてき", pattern: "HL.LHHHHH-", gloss: "semi-permanent",
    furigana: [["半", "はん"], ["永", "えい"], ["久", "きゅう"], ["的", "てき"]] },
  { expression: "手を打つ", reading: "てをうつ", pattern: "HL.HL", rules: "v5", gloss: "to take measures",
    furigana: [["手", "て"], ["を", ""], ["打", "う"], ["つ", ""]] },
  { expression: "月雪花", reading: "つきゆきはな", pattern: "LH.LH.LH", gloss: "moon, snow and flowers" },
  { expression: "千載一遇", reading: "せんざいいちぐう", pattern: "LHHH-.LHLL", gloss: "once in a lifetime; one ruby over both phrases" },
];
const browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true,
  args: ["--no-sandbox", "--force-color-profile=srgb"] });
async function open(dir, theme, words, width, height, columns) {
  const page = await browser.newPage();
  page.on("console", message => console.log("console", message.text()));
  page.on("pageerror", error => console.log("pageerror", error.message));
  await page.setViewport({ width: width * columns, height, deviceScaleFactor: 2 });
  await page.setContent(`<!doctype html><meta charset="utf-8"><body style="margin:0;background:${theme === "light" ? "#fff" : "#111"}"><p id="text"></p>`);
  for (const file of ["reader-options.js", "external-links.js", "render/glossary.js", "render/popup.js"]) {
    await page.addScriptTag({ path: join(dir, "extension", file) });
  }
  await page.evaluate(({ css, theme, words, width }) => {
    window.views = words.map((word, index) => {
      const host = document.createElement("div");
      document.body.append(host);
      const shadow = host.attachShadow({ mode: "open" });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
      const popup = document.createElement("div");
      popup.className = "gsm-hoshidicts-popup";
      popup.style.cssText = `position:absolute;left:8px;top:${8 + index * 158}px;width:${width - 16}px;height:150px`;
      shadow.append(popup);
      const options = { ...HDReaderOptions.normaliseOptions({}), popupTheme: theme, showPitchAccentColors: true,
        showPitchAccentGraph: true, showPopupAudioButton: false, personalDictionaryEnabled: false,
        pitchAccentFuriganaStyle: word.style ?? "contour" };
      HDPopup.createPopupAppearance(host).update({ ...options, popupWidthPx: width - 16, popupHeightPx: 150 });
      const view = HDPopup.createPopupView({ document, window, popup,
        appendExpressionRuby: HDGlossary.appendExpressionRuby,
        createPronunciationPitchAccent: HDGlossary.createPronunciationPitchAccent,
        appendTextOnlyGlossary: HDGlossary.appendTextOnlyGlossary, parseTagList: HDGlossary.parseTagList, positionPopup() {} });
      const source = document.querySelector("#text");
      const results = [{ matched: word.expression, deinflected: word.expression, trace: [], preprocessorSteps: 0, term: {
        expression: word.expression, reading: word.reading, rules: word.rules ?? "", score: 0, frequencies: [],
        furigana: word.furigana?.map(([text, reading]) => ({ text, reading })),
        pitches: [{ dictionary: "NHK", transcriptions: [], pitches: [{ position: 0, pattern: word.pattern, nasal: [], devoice: [] }] }],
        glossaries: [{ dictionary: "Dictionary", definitionTags: "", termTags: "", glossary: JSON.stringify([word.gloss]) }] } }];
      const render = () => view.renderResults(results, { anchor: source, query: word.expression, sentence: word.expression,
        sourceElements: [source], matchOffset: 0 }, options);
      render();
      return { popup, render };
    });
  }, { css: readFileSync(join(dir, "extension/render/reader.css"), "utf8"), theme, words, width });
  await page.evaluate(() => document.fonts.ready);
  return page;
}
const colours = page => page.evaluate(() => window.views.map(({ popup }) => {
  const seen = node => { const s = getComputedStyle(node); const after = getComputedStyle(node, "::after");
    return `${node.localName}.${node.getAttribute("class") ?? ""} ${node.textContent.slice(0, 6)} color=${s.color} top=${s.borderTopColor} bottom=${s.borderBottomColor} after=${after.color}/${after.borderTopColor} stroke=${s.stroke}`; };
  return [...popup.querySelectorAll(".gsm-hoshidicts-expression, .gsm-hoshidicts-expression > *, .gsm-hoshidicts-pitch-contour > *, .pronunciation-graph-line")].map(seen);
}));
try {
  for (const theme of ["light", "default"]) {
    for (const [name, dir] of [["main", mainDir], ["branch", branchDir]]) {
      const page = await open(dir, theme, WORDS, 420, 8 + WORDS.length * 158, 1);
      await page.screenshot({ path: join(out, `${name}-${theme}.png`) });
      if (name === "branch" && theme === "light") {
        console.log(JSON.stringify((await colours(page))[0], null, 1));
        await page.evaluate(() => { for (const { popup } of window.views) popup.dataset.definitionBlurState = "blurred"; });
        console.log("BLURRED", JSON.stringify((await colours(page))[0], null, 1));
        await page.evaluate(() => { for (const { popup } of window.views) delete popup.dataset.definitionBlurState; });
        await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
        const cdp = await page.createCDPSession();
        await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
        console.log("FORCED", JSON.stringify((await colours(page))[0], null, 1));
        await page.screenshot({ path: join(out, "branch-forced.png") });
      }
      if (name === "branch") {
        const over = await open(dir, theme, WORDS.map(word => ({ ...word, style: "overline" })), 420, 8 + WORDS.length * 158, 1);
        await over.screenshot({ path: join(out, `branch-${theme}-overline.png`) });
      }
    }
  }
  const pages = { main: await open(mainDir, "light", WORDS.slice(0, 1).concat({ ...WORDS[0], pattern: "LHHHHHHL" }), 420, 400, 1),
    branch: await open(branchDir, "light", WORDS.slice(0, 1).concat({ ...WORDS[0], pattern: "LHHHHHHL" }), 420, 400, 1) };
  for (const [label, index] of [["two phrases", 0], ["one phrase", 1]]) {
    const samples = { main: [], branch: [] };
    for (let round = 0; round < 220; round += 1) {
      for (const name of round % 2 ? ["branch", "main"] : ["main", "branch"]) {
        await pages[name].bringToFront();
        const ms = await pages[name].evaluate(i => { const start = performance.now();
          for (let n = 0; n < 10; n += 1) { window.views[i].render(); void window.views[i].popup.offsetHeight; }
          return (performance.now() - start) / 10; }, index);
        if (round >= 20) samples[name].push(ms);
      }
    }
    for (const [name, values] of Object.entries(samples)) {
      values.sort((a, b) => a - b);
      console.log(`${label} ${name}: render + layout median ${values[100].toFixed(3)} ms (p25 ${values[50].toFixed(3)}, p75 ${values[150].toFixed(3)})`);
    }
  }
} finally { await browser.close(); }
