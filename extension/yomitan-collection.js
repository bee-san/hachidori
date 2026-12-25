/*
 * Yomitan's dictionary collection file: Settings → Backup → Export Dictionary
 * Collection there writes its whole `dict` IndexedDB database as one
 * dexie-export-import JSON document. docs/yomitan-collection.md describes it.
 *
 * Reading one makes an ordinary Yomitan archive of each dictionary in it, which
 * the normal import then installs. The engine writes one in
 * yomitan-collection-export.js.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Writer, ZipWriter, Uint8ArrayReader } from "./vendor/zip.js";
import { decodeBase64 } from "./base64.js";

const READ_BYTES = 4 * 1024 * 1024;
const ARCHIVE_PART_BYTES = 4 * 1024 * 1024;
// Yomitan's own dictionaries put about this many rows in a bank.
const BANK_ROWS = 10_000;

const QUOTE = 0x22, BACKSLASH = 0x5c;
const OPEN_ARRAY = 0x5b, CLOSE_ARRAY = 0x5d, OPEN_OBJECT = 0x7b, CLOSE_OBJECT = 0x7d;
// The depths of the document's nesting that matter: { data: { data: [ { rows: [ row.
const TABLE_DEPTH = 4, ROWS_DEPTH = 5;

const text = new TextDecoder();
const utf8 = new TextEncoder();

// The index of the string's closing quote at or after `from`, or -1.
function closingQuote(bytes, from) {
  let quote = bytes.indexOf(QUOTE, from);
  while (quote !== -1) {
    let slashes = 0;
    while (quote - slashes > from && bytes[quote - slashes - 1] === BACKSLASH) slashes += 1;
    if (slashes % 2 === 0) return quote;
    quote = bytes.indexOf(QUOTE, quote + 1);
  }
  return -1;
}

// Splits the document into its rows as its bytes arrive. A collection is often
// larger than the longest string JavaScript can hold, so it can't be parsed in one go.
class RowSplitter {
  bytes = new Uint8Array(0);
  at = 0;
  // Where the table header or row being read starts, or -1.
  start = -1;
  depth = 0;
  inString = false;
  table = null;

  // The complete rows that end in `chunk`, as { table, row }.
  * push(chunk) {
    const keep = this.start === -1 ? this.at : this.start;
    const bytes = new Uint8Array(this.bytes.length - keep + chunk.length);
    bytes.set(this.bytes.subarray(keep));
    bytes.set(chunk, this.bytes.length - keep);
    this.at -= keep;
    if (this.start !== -1) this.start = 0;
    this.bytes = bytes;
    while (this.at < bytes.length) {
      if (this.inString) {
        if (!this.skipString()) return;
        continue;
      }
      const byte = bytes[this.at];
      if (byte === QUOTE) this.inString = true;
      else if (byte === OPEN_ARRAY || byte === OPEN_OBJECT) this.open();
      else if (byte === CLOSE_ARRAY || byte === CLOSE_OBJECT) {
        const row = this.close();
        if (row !== null) yield { table: this.table, row };
      }
      this.at += 1;
    }
  }

  // Whether the string ends in the bytes read so far.
  skipString() {
    const end = closingQuote(this.bytes, this.at);
    this.inString = end === -1;
    this.at = this.inString ? this.bytes.length : end + 1;
    // Backslashes at the end are read again with the next chunk, whose first
    // character they may escape.
    while (this.inString && this.bytes[this.at - 1] === BACKSLASH) this.at -= 1;
    return !this.inString;
  }

  open() {
    this.depth += 1;
    if (this.depth === TABLE_DEPTH || this.depth === ROWS_DEPTH + 1) this.start = this.at;
    else if (this.depth === ROWS_DEPTH) {
      this.table = JSON.parse(`${text.decode(this.bytes.subarray(this.start, this.at + 1))}]}`);
      this.start = -1;
    }
  }

  close() {
    this.depth -= 1;
    if (this.depth === ROWS_DEPTH) {
      const row = JSON.parse(text.decode(this.bytes.subarray(this.start, this.at + 1)));
      this.start = -1;
      return row;
    }
    if (this.depth === TABLE_DEPTH - 1) this.start = -1;
    return null;
  }
}

// Every database row of the file as { table: "terms", value }.
async function* collectionRows(file, onProgress, readBytes) {
  const head = await file.slice(0, 1024).text();
  if (!/^\s*\{\s*"formatName"\s*:\s*"dexie"/u.test(head)) {
    throw new Error("This is not a Yomitan dictionary collection.");
  }
  const splitter = new RowSplitter();
  for (let offset = 0; offset < file.size; offset += readBytes) {
    onProgress(offset / file.size);
    const chunk = new Uint8Array(await file.slice(offset, offset + readBytes).arrayBuffer()); // NOSONAR: chunks are read in order
    for (const { table, row } of splitter.push(chunk)) {
      // Values JSON cannot hold are tagged in `$types`, which wraps an array.
      const plain = Array.isArray(row.$) ? row.$ : row;
      yield { table: table.tableName, value: table.inbound ? plain : plain[1] };
    }
  }
  if (splitter.depth !== 0) throw new Error("The collection file is incomplete. Export it from Yomitan again.");
}

// Applies `change` to every image of a glossary: Yomitan's importer stores each
// with the size of its file and moves the size the dictionary asked for.
export function mapGlossaryImages(glossary, change) {
  const content = node => {
    if (Array.isArray(node)) return node.map(content);
    if (node === null || typeof node !== "object") return node;
    if (node.tag === "img") return change(node);
    return node.content === undefined ? node : { ...node, content: content(node.content) };
  };
  return glossary.map(item => {
    if (item?.type === "image") return change(item);
    return item?.type === "structured-content" ? { ...item, content: content(item.content) } : item;
  });
}

function archiveImage({ width, height, preferredWidth, preferredHeight, ...image }) {
  return {
    ...image,
    ...(preferredWidth === undefined ? {} : { width: preferredWidth }),
    ...(preferredHeight === undefined ? {} : { height: preferredHeight }),
  };
}

const string = value => (typeof value === "string" ? value : "");

// Each table's bank in an archive, and a database row as that bank's row.
const BANKS = {
  terms: ["term_bank", row => [row.expression, string(row.reading), string(row.definitionTags), string(row.rules),
    row.score, mapGlossaryImages(row.glossary, archiveImage), row.sequence ?? 0, string(row.termTags)]],
  termMeta: ["term_meta_bank", row => [row.expression, row.mode, row.data]],
  kanji: ["kanji_bank", row => [row.character, row.onyomi, row.kunyomi, row.tags, row.meanings, row.stats ?? {}]],
  kanjiMeta: ["kanji_meta_bank", row => [row.character, row.mode, row.data]],
  tagMeta: ["tag_bank", row => [row.name, row.category, row.order, row.notes, row.score]],
};

const INDEX_KEYS = ["title", "revision", "sequenced", "minimumYomitanVersion", "author", "url", "description",
  "attribution", "sourceLanguage", "targetLanguage", "frequencyMode", "isUpdatable", "indexUrl", "downloadUrl"];

// Joins the archive's many small writes into a few Blobs, which the browser
// can keep on disk.
class ArchiveWriter extends Writer {
  parts = [];
  pending = [];
  pendingBytes = 0;

  writeUint8Array(bytes) {
    this.pending.push(bytes.slice());
    this.pendingBytes += bytes.length;
    if (this.pendingBytes >= ARCHIVE_PART_BYTES) this.flush();
  }

  flush() {
    this.parts.push(new Blob(this.pending));
    this.pending = [];
    this.pendingBytes = 0;
  }

  getData() {
    this.flush();
    return new Blob(this.parts, { type: "application/zip" });
  }
}

class DictionaryArchive {
  zip = new ZipWriter(new ArchiveWriter(), { useWebWorkers: false });
  banks = new Map();

  async add(name, bytes, options) {
    return this.zip.add(name, new Uint8ArrayReader(bytes), options);
  }

  async addRow(table, value) {
    const [name, bankRow] = BANKS[table];
    const bank = this.banks.get(name) ?? { count: 0, rows: [] };
    this.banks.set(name, bank);
    bank.rows.push(JSON.stringify(bankRow(value)));
    if (bank.rows.length === BANK_ROWS) await this.writeBank(name, bank);
  }

  async writeBank(name, bank) {
    bank.count += 1;
    const rows = bank.rows;
    bank.rows = [];
    await this.add(`${name}_${bank.count}.json`, utf8.encode(`[${rows.join(",\n")}]`));
  }

  async finish(summary) {
    for (const [name, bank] of this.banks) {
      if (bank.rows.length > 0) await this.writeBank(name, bank); // NOSONAR: entries go into one archive in order
    }
    // The rows have the format 3 shape, whichever format they were imported from.
    const index = Object.fromEntries(INDEX_KEYS.filter(key => summary[key] !== undefined).map(key => [key, summary[key]]));
    await this.add("index.json", utf8.encode(JSON.stringify({ ...index, format: 3 })));
    if (summary.styles) await this.add("styles.css", utf8.encode(summary.styles));
    return this.zip.close();
  }
}

// One Yomitan archive per dictionary of a collection file, in the file's
// order: [{ title, archive: Blob }].
export async function readYomitanCollection(file, { onProgress = () => {}, signal, readBytes = READ_BYTES } = {}) {
  const summaries = [];
  const archives = new Map();
  for await (const { table, value } of collectionRows(file, onProgress, readBytes)) {
    signal?.throwIfAborted();
    if (table === "dictionaries") {
      summaries.push(value);
      continue;
    }
    const archive = archives.get(value.dictionary) ?? new DictionaryArchive();
    archives.set(value.dictionary, archive);
    // Images are already compressed.
    if (table === "media") await archive.add(value.path, decodeBase64(value.content), { level: 0 });
    else if (Object.hasOwn(BANKS, table)) await archive.addRow(table, value);
  }
  const dictionaries = [];
  for (const summary of summaries) {
    signal?.throwIfAborted();
    const archive = archives.get(summary.title) ?? new DictionaryArchive();
    dictionaries.push({ title: summary.title, archive: await archive.finish(summary) }); // NOSONAR: one archive is held open at a time
  }
  if (dictionaries.length === 0) throw new Error("This Yomitan collection has no dictionaries.");
  return dictionaries;
}
