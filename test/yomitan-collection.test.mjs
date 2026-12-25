// Yomitan dictionary collections (#833): the file Hachidori writes through the
// real engine, and the archives it makes of one Yomitan wrote.
import assert from "node:assert/strict";
import test from "node:test";
import createHoshidicts from "../extension/vendor/hoshidicts.mjs";
import { readYomitanCollection } from "../extension/yomitan-collection.js";
import { writeYomitanCollection } from "../extension/yomitan-collection-export.js";
import { KANJI, STYLES, TAGS, TERMS, TERM_META, TITLE, TRAINED_TERMS, TRAINED_TITLE, buildFixtureZip, buildTitledZip,
  buildTrainedZip, makePng } from "./make-fixture.mjs";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 16"/>';
const IMAGE_TITLE = "Images \"and\" 絵\\文字";
// What an image keeps apart from its size, and text the file has to escape.
const IMAGE_TERMS = [["絵", "え", "", "", 1.5, [
  { type: "image", path: "a.svg", width: 3, height: 2 },
  { type: "text", text: "quote \" backslash \\ ] } newline \n end\\" },
  { type: "structured-content", content: ["a", { tag: "div", content: { tag: "img", path: "a.svg", height: 1.2, sizeUnits: "em" } }] },
], 7, ""]];

const engine = await createHoshidicts();
engine.ccall("hdw_init_storage", "number", ["number"], [0]);
let imports = 0;

function install(zip) {
  engine.FS.writeFile("/archive.zip", new Uint8Array(zip));
  const root = `/dicts/${imports += 1}`;
  engine.FS.mkdir(root);
  const report = JSON.parse(engine.ccall("hdw_import", "string", ["string", "string", "number"], ["/archive.zip", root, 0]));
  assert.equal(report.success, true, report.error);
  return `${root}/${engine.FS.readdir(root).find(name => !name.startsWith("."))}`;
}

function* rows(path, bytes = 200) {
  assert.equal(engine.ccall("hdw_rows_open", "number", ["string"], [path]), 1);
  for (;;) {
    const part = JSON.parse(engine.ccall("hdw_rows_next", "string", ["number"], [bytes]));
    assert.equal(engine.ccall("hdw_last_error", "string", [], []), "");
    if (part.length === 0) break;
    yield part;
  }
  engine.ccall("hdw_rows_close", null, [], []);
}

function installed(path) {
  const summary = JSON.parse(engine.FS.readFile(`${path}/index.json`, { encoding: "utf8" }));
  const media = engine.FS.readdir(path).includes("media.bin") ? engine.FS.readFile(`${path}/media.bin`) : null;
  return { title: summary.title, summary, rows: () => rows(path),
    media: media && { size: media.length, read: async (offset, length) => media.slice(offset, offset + length) },
    mediaType: name => (name.endsWith(".svg") ? "image/svg+xml" : "image/png") };
}

async function collectionOf(paths) {
  const parts = [];
  await writeYomitanCollection(paths.map(installed), async part => { parts.push(part); });
  return new File(parts, "yomitan-dictionaries.json");
}

test("the engine reads a package back as its bank rows", () => {
  const read = zip => [...rows(install(zip))].flat();
  const term = ([expression, reading, definitionTags, rules, score, glossary, , termTags]) =>
    [0, expression, reading || expression, definitionTags, rules, score, glossary, termTags];
  assert.deepEqual(read(buildFixtureZip()), [
    ...TERMS.map(term), ...TERM_META.map(row => [1, ...row]), ...KANJI.map(row => [2, ...row]),
  ]);
  assert.deepEqual(read(buildTrainedZip()), TRAINED_TERMS.map(term));
  assert.equal(engine.ccall("hdw_rows_open", "number", ["string"], ["/dicts/none"]), 0);
  assert.match(engine.ccall("hdw_last_error", "string", [], []), /not an imported dictionary directory/u);
});

test("a collection has Yomitan's database rows", async () => {
  const file = await collectionOf([
    install(buildFixtureZip()), install(buildTitledZip(IMAGE_TITLE, { terms: IMAGE_TERMS, mediaEntries: [["a.svg", SVG]] })),
  ]);
  const { data, ...format } = JSON.parse(await file.text());
  assert.deepEqual(format, { formatName: "dexie", formatVersion: 1 });
  assert.deepEqual([data.databaseName, data.databaseVersion], ["dict", 6]);
  const table = name => data.data.filter(part => part.tableName === name)
    .flatMap(part => part.rows.map(row => (part.inbound ? row : row[1])));
  assert.deepEqual(data.tables.map(({ name, rowCount }) => [name, rowCount]),
    data.tables.map(({ name }) => [name, table(name).length]));
  assert.deepEqual(table("dictionaries").map(({ title, styles, tags }) => [title, styles, tags]),
    [[TITLE, STYLES, undefined], [IMAGE_TITLE, "", undefined]]);
  assert.deepEqual(table("tagMeta")[0], { name: TAGS[0][0], category: TAGS[0][1], order: 0, notes: TAGS[0][3], score: 0, dictionary: TITLE });
  assert.deepEqual(table("media").at(-1), { id: 2, dictionary: IMAGE_TITLE, path: "a.svg", mediaType: "image/svg+xml", width: 32, height: 16,
    content: btoa(SVG), $types: { content: "arraybuffer" } });
  // Yomitan's renderer reads an image's own size and the asked one apart, and
  // shows nothing for a text object.
  assert.deepEqual(table("terms").at(-1).glossary, [
    { type: "image", path: "a.svg", width: 32, height: 16, preferredWidth: 3, preferredHeight: 2 },
    IMAGE_TERMS[0][5][1].text,
    { type: "structured-content", content: ["a", { tag: "div", content: { tag: "img", path: "a.svg", width: 32, height: 16, preferredHeight: 1.2, sizeUnits: "em" } }] },
  ]);
});

test("an exported collection imports as the same dictionaries, wherever its reads end", async () => {
  const paths = [install(buildFixtureZip()), install(buildTrainedZip()),
    install(buildTitledZip(IMAGE_TITLE, { terms: IMAGE_TERMS, mediaEntries: [["a.svg", SVG], ["b.png", makePng()]] }))];
  const file = await collectionOf(paths);
  const whole = await readYomitanCollection(file, { readBytes: 5 });
  assert.deepEqual(whole.map(({ title }) => title), [TITLE, TRAINED_TITLE, IMAGE_TITLE]);
  for (const [index, { archive }] of whole.entries()) {
    const copy = install(await archive.arrayBuffer());
    const [before, after] = [paths[index], copy].map(path => [...rows(path, 1e6)].flat());
    // A { type: "text" } item and its string are the same definition.
    const plain = JSON.parse(JSON.stringify(before), (key, value) => (value?.type === "text" ? value.text : value));
    assert.deepEqual(after, plain);
    const facts = path => {
      const { importDate, sequenced, ...summary } = installed(path).summary;
      return summary;
    };
    assert.deepEqual(facts(copy), facts(paths[index]));
    if (paths[index] !== paths[1]) assert.deepEqual(engine.FS.readFile(`${copy}/media.bin`), engine.FS.readFile(`${paths[index]}/media.bin`));
  }
});

test("other and cut-off files are refused", async () => {
  await assert.rejects(readYomitanCollection(new File(['{"options":{}}'], "yomitan-settings.json")), /not a Yomitan dictionary collection/u);
  const file = await collectionOf([install(buildFixtureZip())]);
  await assert.rejects(readYomitanCollection(file.slice(0, file.size - 100)), /incomplete/u);
});
