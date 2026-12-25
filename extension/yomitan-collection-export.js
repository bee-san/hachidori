/*
 * Writes installed dictionaries as a Yomitan dictionary collection file, which
 * Yomitan's Import Dictionary Collection and Hachidori's own import read
 * (docs/yomitan-collection.md). The engine loads this only for an export.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { encodeBase64 } from "./base64.js";
import { mapGlossaryImages } from "./yomitan-collection.js";

// Yomitan's `dict` database as dexie-export-import describes it: the version
// is a tenth of the IndexedDB one, and "++" alone is a key outside the row.
const DATABASE = { databaseName: "dict", databaseVersion: 6 };
const SCHEMAS = {
  dictionaries: "++,title,version",
  kanji: "++,character,dictionary",
  kanjiMeta: "++,character,dictionary",
  media: "++id,dictionary,path",
  tagMeta: "++,dictionary,name",
  termMeta: "++,dictionary,expression",
  terms: "++id,dictionary,expression,expressionReverse,reading,readingReverse,sequence",
};
const KEY_IN_ROW = new Set(["media", "terms"]);

const MEDIA_READ_BYTES = 4 * 1024 * 1024;
// The size Yomitan gives an image that names none.
const UNKNOWN_SIZE = { width: 100, height: 100 };

const text = new TextDecoder();

// A hdw_rows_next row of each type as the row of its table. The engine keeps no
// sequence numbers, and Yomitan reads a term without one as unsequenced, so the
// summary says so too: Yomitan offers only sequenced dictionaries as the main one.
const ROW_VALUES = [
  ["terms", ([, expression, reading, definitionTags, rules, score, glossary, termTags]) =>
    ({ expression, reading, definitionTags, rules, score, glossary, termTags })],
  ["termMeta", ([, expression, mode, data]) => ({ expression, mode, data })],
  ["kanji", ([, character, onyomi, kunyomi, tags, meanings, stats]) => ({ character, onyomi, kunyomi, tags, meanings, stats })],
  ["kanjiMeta", ([, character, mode, data]) => ({ character, mode, data })],
];

function svgSize(bytes) {
  const tag = /<svg\b[^>]*>/iu.exec(text.decode(bytes))?.[0] ?? "";
  const side = name => Number(new RegExp(String.raw`\s${name}\s*=\s*["']([\d.]+)(?:px)?["']`, "iu").exec(tag)?.[1]);
  const [, , boxWidth, boxHeight] = (/\sviewBox\s*=\s*["']([^"']*)["']/iu.exec(tag)?.[1] ?? "").trim().split(/[\s,]+/u).map(Number);
  const size = side("width") > 0 && side("height") > 0
    ? { width: side("width"), height: side("height") } : { width: boxWidth, height: boxHeight };
  return size.width > 0 && size.height > 0 ? size : UNKNOWN_SIZE;
}

async function imageSize(bytes, mediaType) {
  if (mediaType === "image/svg+xml") return svgSize(bytes);
  try {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mediaType }));
    const { width, height } = bitmap;
    bitmap.close();
    return { width, height };
  } catch {
    return UNKNOWN_SIZE;
  }
}

// The files of a package's media.bin: [u16 path length][path][u32 size][bytes].
async function* mediaFiles({ size, read }) {
  let window = new Uint8Array(0), windowStart = 0, at = 0;
  const take = async length => {
    if (at + length > windowStart + window.length) {
      window = await read(at, Math.min(Math.max(length, MEDIA_READ_BYTES), size - at));
      windowStart = at;
    }
    const bytes = window.subarray(at - windowStart, at - windowStart + length);
    if (bytes.length !== length) throw new Error("media.bin is damaged");
    at += length;
    return bytes;
  };
  const number = bytes => bytes.reduceRight((value, byte) => value * 256 + byte, 0);
  while (at < size) {
    const path = text.decode(await take(number(await take(2)))); // NOSONAR: records follow each other
    yield { path, bytes: await take(number(await take(4))) }; // NOSONAR: records follow each other
  }
}

function databaseGlossary(glossary, sizes) {
  return mapGlossaryImages(glossary, ({ width: preferredWidth, height: preferredHeight, ...image }) => ({
    ...image, ...(sizes.get(image.path) ?? UNKNOWN_SIZE), preferredWidth, preferredHeight,
  })).map(item => (item?.type === "text" ? item.text : item));
}

class CollectionWriter {
  keys = {};
  table = null;

  constructor(write) {
    this.write = write;
  }

  async open(rowCounts) {
    const tables = Object.entries(SCHEMAS).map(([name, schema]) => ({ name, schema, rowCount: rowCounts[name] ?? 0 }));
    const document = JSON.stringify({ formatName: "dexie", formatVersion: 1, data: { ...DATABASE, tables, data: [] } });
    this.tail = document.slice(-3);
    await this.write(document.slice(0, -3));
  }

  // A table may have several parts, one per dictionary, which the readers
  // import one after the other.
  async rows(table, values) {
    if (values.length === 0) return;
    let separator = ",";
    if (this.table !== table) {
      const header = JSON.stringify({ tableName: table, inbound: KEY_IN_ROW.has(table), rows: [] }).slice(0, -2);
      separator = `${this.table === null ? "" : "]},"}${header}`;
      this.table = table;
    }
    const rows = values.map(value => {
      this.keys[table] = (this.keys[table] ?? 0) + 1;
      return JSON.stringify(KEY_IN_ROW.has(table) ? { id: this.keys[table], ...value } : [this.keys[table], value]);
    });
    await this.write(separator + rows.join(","));
  }

  async close() {
    await this.write(`${this.table === null ? "" : "]}"}${this.tail}`);
  }
}

function rowCounts(summaries) {
  const total = table => summaries.reduce((sum, { counts }) => sum + (counts?.[table]?.total ?? 0), 0);
  return { ...Object.fromEntries(Object.keys(SCHEMAS).map(table => [table, total(table)])), dictionaries: summaries.length };
}

// Writes the images, and returns each one's size by its path.
async function writeMedia(writer, dictionary, media, mediaType) {
  const sizes = new Map();
  for await (const { path, bytes } of mediaFiles(media)) {
    const type = mediaType(path);
    if (!type.startsWith("image/")) continue;
    const size = await imageSize(bytes, type);
    sizes.set(path, size);
    await writer.rows("media", [{ dictionary, path, mediaType: type, ...size, content: encodeBase64(bytes),
      $types: { content: "arraybuffer" } }]);
  }
  return sizes;
}

async function writeDictionary(writer, { title, summary: { tags = [], ...summary }, media, mediaType, rows }) {
  await writer.rows("dictionaries", [{ ...summary, sequenced: false }]);
  await writer.rows("tagMeta", tags.map(tag => ({ ...tag, dictionary: title })));
  const sizes = media === null ? new Map() : await writeMedia(writer, title, media, mediaType);
  for await (const part of rows()) {
    for (const [type, [table, value]] of ROW_VALUES.entries()) {
      const values = part.filter(row => row[0] === type).map(row => ({ ...value(row), dictionary: title }));
      if (table === "terms") for (const term of values) term.glossary = databaseGlossary(term.glossary, sizes);
      await writer.rows(table, values); // NOSONAR: the file is written in order
    }
  }
}

// Writes the file through `write(text)`. Each dictionary is { title, summary:
// its index.json, media: { size, read(offset, length) } or null, mediaType(path),
// rows(): its hdw_rows_next replies, one after the other }.
export async function writeYomitanCollection(dictionaries, write) {
  const writer = new CollectionWriter(write);
  await writer.open(rowCounts(dictionaries.map(({ summary }) => summary)));
  for (const dictionary of dictionaries) {
    try {
      await writeDictionary(writer, dictionary); // NOSONAR: the file is written in order
    } catch (error) {
      throw new Error(`Could not export ${dictionary.title}: ${error?.message ?? error}`, { cause: error });
    }
  }
  await writer.close();
}
