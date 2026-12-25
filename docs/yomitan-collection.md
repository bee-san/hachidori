# Yomitan dictionary collections

Yomitan's Settings → Backup → **Export Dictionary Collection** saves every
installed dictionary as one JSON file, and **Import Dictionary Collection**
replaces its library with such a file. Hachidori reads and writes the same file
(#833), so a library can move in either direction without its original ZIPs.

## Using it

- **From Yomitan.** Choose or drop the `yomitan-dictionaries-….json` file in
  Settings → Dictionaries → Add dictionaries, alone or with other files. Each
  dictionary in it then imports as its own ZIP would: one already installed asks
  whether to replace it, a failed one does not stop the rest, and nothing else in
  the library changes. A linked browser sends the dictionaries to its host.
- **To Yomitan, or another Hachidori.** Settings → Backup & restore → **Export
  collection**. Yomitan replaces its own library when it imports the file, and
  asks for the dictionaries to be enabled again afterwards.

The export holds every imported dictionary, disabled ones too, in library order
with its terms, frequencies, pitch accents, kanji, tags, styles and images. It
leaves out personal dictionaries, settings, display names, groups and update
schedules; a [backup](backup-format.md) keeps those. The file is uncompressed
text with images in Base64, as Yomitan's is, so it is many times larger than a
backup.

The engine does not store term sequence numbers, so an exported dictionary is
marked unsequenced: Yomitan's **Group related terms** result mode does not offer
it as the main dictionary until Yomitan updates it or imports its original ZIP. Images of types the
popup does not show (anything but AVIF, GIF, JPEG, PNG, SVG and WebP) are left
out.

## The file

It is a [dexie-export-import](https://www.npmjs.com/package/dexie-export-import)
document, format version 1, of Yomitan's `dict` IndexedDB database at version 60
(`databaseVersion` 6):

```text
{ "formatName": "dexie", "formatVersion": 1, "data": {
    "databaseName": "dict", "databaseVersion": 6,
    "tables": [{ "name", "schema", "rowCount" }, …],
    "data": [{ "tableName", "inbound", "rows": […] }, …] } }
```

`terms` and `media` rows are inbound: the row is the value, with its `id`. Rows
of `dictionaries` (Yomitan's summary of the index), `termMeta`, `kanji`,
`kanjiMeta` and `tagMeta` are `[key, value]` pairs. A value JSON cannot hold is
named in the row's `$types`, which here is only an image's `ArrayBuffer`, in
Base64.

Yomitan's importer stores an image in a glossary with the size of its file as
`width` and `height` and the size the dictionary asked for as `preferredWidth`
and `preferredHeight`; and a `{ "type": "text" }` definition as its string. The
export makes the first change and the second, and the import undoes the first.

## How it works

**Import** (`yomitan-collection.js`, in Settings). A collection is often larger
than the longest string JavaScript can hold, so the file is read in 4 MiB
pieces, split into rows by its brackets and quotes, and each row is parsed on its
own. Rows go into one Yomitan archive per dictionary, in banks of 10,000, whose
finished parts are Blobs the browser can keep on disk. The archives then take the
place of the chosen file in the ordinary import.

**Export** (`yomitan-collection-export.js`, in the engine worker).
`hdw_rows_open`, `hdw_rows_next` and `hdw_rows_close` (`wasm/dictionary_rows.hpp`)
read a package's `blobs.bin` back as Yomitan bank rows, about 1 MiB at a time and
in bank order, whether or not it is loaded. The rest comes from its `index.json`
and `media.bin`. On direct OPFS the file is written to `.hdw-backup-files/`, and
saved and removed like a [backup](backup-format.md#using-a-backup). Each piece
is an engine turn of its own, so lookups keep answering, while imports, updates
and removals wait until the export has finished.

`test/yomitan-collection.test.mjs` checks the native rows, the database rows and
a round trip through the real engine.
