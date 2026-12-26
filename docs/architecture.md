# Architecture

Hachidori uses a WebAssembly dictionary engine in a Chrome Manifest V3
extension, with a service worker and offscreen document. The Firefox build runs
the same code in a background page that holds the offscreen document in a
frame; [Firefox](firefox.md) describes what differs.

The reader popup uses a closed shadow root, so neither page scripts nor
extensions such as Dark Reader (or a site's own dark theme built on its
library) can rewrite its palette, dictionary styles or Custom CSS. The
JavaScript of **Advanced → User scripts** ([user scripts](user-scripts.md))
still reaches the popup through `host.shadowRoot`. The service worker registers
`custom-javascript-bridge.js` ahead of that code in the same user-script world. When the reader builds its host it dispatches
`hachidori-popup-root` on it, the bridge attaches the closed root from that
world and returns it to those scripts alone, and the reader reads it back with
`chrome.dom.openOrClosedShadowRoot` (Chrome) or `openOrClosedShadowRoot`
(Firefox). Where user scripts do not run (Chrome's Allow User Scripts switch
is off, Firefox has not granted them, in frames and on extension pages) the
reader attaches the closed root itself. An [overlay](overlay-mode.md) host has
neither the user-script API nor `chrome.dom`: each page's reader asks the
worker as it starts, the worker runs the scripts in that document's own world
without the bridge, and the reader attaches an open root while a switched-on
user script has JavaScript. The host waits for the reader's first
read of the stored options, so a lookup that starts before them still gets the
right root. A script added or changed runs from the reading page's next load.
If a lookup builds the popup before the page's user scripts have run, the
reader attaches its own closed root, and saved scripts cannot reach that popup
until the page loads again. The Design preview remains open inside its
extension page. The [search page](#search-page) runs the same script in its
sandboxed frame, in the reader's own world, where nothing but the extension
can reach the popup, so the reader there attaches an open root while a
switched-on user script has JavaScript.

## Runtime layout

```text
web page
  └─ content.js, with content-scan.js and content-dictionaries.js
       ├─ scans Japanese text near the pointer
       ├─ renders the popup in an isolated shadow root
       └─ appends popup Note entries to the managed custom source

settings.html / content.js
  └─ extension runtime messaging
       └─ background.js, with the background-*.js modules it imports
            ├─ MV3 service worker
            ├─ owns chrome.storage.local dictionary metadata
            ├─ atomically owns the revisioned custom source document
            ├─ checks managed update indexes and owns one next-due alarm
            ├─ owns two retained daily snapshots and their next-due alarm
            ├─ creates or reconnects to offscreen.html
            └─ relays requests without holding engine state
                 └─ offscreen.js
                      ├─ probes pthread, shared-memory, and direct-OPFS support
                      ├─ primary: engine-worker.js
                      │    ├─ pthread Wasm + WasmFS direct OPFS
                      │    └─ import-worker.js: a second instance per hd_import
                      ├─ no OPFS access handles: engine-worker-idbfs.js
                      │    └─ pthread Wasm + classic FS + IDBFS
                      ├─ no shared memory: engine-worker-local.js
                      │    └─ single-thread Wasm + classic FS + IDBFS
                      └─ no workers: engine-service.js in the document
                           └─ single-thread Wasm + IDBFS
```

Chrome’s service worker can be terminated after an idle period without
discarding loaded dictionaries. A later request recreates the routing context
while the offscreen engine remains authoritative. Runtime requests carry
explicit IDs, generations, and result message types so stale or malformed
replies fail closed.

`background.js` registers every service-worker listener and runs its start-up;
the code they call lives in modules it imports. `background-core.js` holds the
message targets, storage keys, offscreen relay, serialized storage queue
(`serialiseStorage`, `writeLocalState`) and the dictionary-state and options
rules; `background-requests.js` the requests the worker answers itself
(`WORKER_HANDLERS`, `handleWorkerRequest`), recommended installs, the
linked-browser dispatcher (`dispatchSharedRequest`) and the Anki gateway, mining
service and duplicate index; `background-anki.js` the Anki routes
(`handleAnkiRequest`), screenshots and word status; `background-backup.js`
backups, `relayEngineRequest` and the alarm handler; `background-updates.js`
managed updates (`handleUpdatesRequest`); `background-sharing.js` the sharing
host and client; `background-video.js` the capture and line audio Netflix,
YouTube and Crunchyroll mining share, with `background-netflix.js`,
`background-youtube.js` and `background-crunchyroll.js` naming each site.

## Primary engine path

On supported Chrome builds, `offscreen.js` starts a dedicated module worker after proving all three capabilities:

- `crossOriginIsolated` and shared `WebAssembly.Memory`;
- module workers;
- a synchronous access handle from the origin-private file system.

`engine-worker.js` loads the pthread WebAssembly build. WasmFS mounts direct OPFS at `/dicts`, so the C++ engine reads its generated indexes without copying them through IndexedDB or the JavaScript heap. The extension manifest supplies the cross-origin isolation policy required by shared Wasm memory and exposes the generated pthread worker asset.

The worker serializes engine mutations and bounds pending requests. Imports,
reimports, managed replacements, custom saves and Note appends, removals, and
reloads cannot race each other.
The offscreen bridge reserves one of its existing 128 pending-request slots
before awaiting capability selection or fallback module loading. The same
admission and mutation lock cover both backends: while a mutation is pending,
reads fail busy at once, so a hover never waits out an import, and every other
request it blocks (an import, a library change, a cleanup) waits in arrival
order and is admitted as the lock is released (#578). A waiting request counts
against the 128 slots. A saturated or mutating bridge answers
status from its last-known snapshot; before backend selection this snapshot
reports loading without claiming a storage backend. Every status reply carries
`mutating`, whether a change holds the lock. Normal status requests
still reach the engine, including its reload recovery path.

Replies, local handler failures, and thrown worker dispatches release their slot
and mutation lock through one settlement path. Engine startup or worker failure
settles every admitted or waiting request once; a late worker reply cannot settle it again.
There is no mutation deadline: a slow custom append must not appear failed while
it can still commit. This admission limit is a transport bound, not a dictionary,
archive, source-document, or background-storage-queue limit.

## Compatibility path

If shared Wasm memory and workers are available but direct OPFS is not, `offscreen.js` starts `engine-worker-idbfs.js`: the same pthread engine on the classic Emscripten FS with IDBFS mounted at `/dicts`. Electron (the GameSentenceMiner host) is the known case: it exposes cross-origin isolation and shared memory but refuses OPFS sync access handles to `chrome-extension://` origins. Imports keep the bounded eight-thread worker group (Jitendex imports in about 1.6 s instead of 3.9 s single-threaded), and the offscreen document's own thread stays free for audio and Anki work during an import. `hd_status` reports `threaded: true` and `storageBackend: "idbfs"`. Only the capability probe's own answer selects this path: a probe that is merely slow, as after a browser crash, is logged and waited for, because an IDBFS engine cannot see dictionaries committed to OPFS (#791).

If shared Wasm memory is unavailable (no cross-origin isolation) but workers are, `offscreen.js` starts `engine-worker-local.js`: the single-thread WebAssembly module in a dedicated worker, through the same `engine-worker-runtime.js` bridge as the pthread workers. Lookups and imports then run off the offscreen document's thread, and the worker can read IndexedDB Blob records by range with `FileReaderSync` (see [memory.md](memory.md)). Low memory mode does not apply to it, so it is never recycled. Only a host without workers loads the single-thread module in the document itself. Either way the build mounts IDBFS at `/dicts`, restores it before opening dictionaries, and synchronizes generated files after a successful import.

Both IDBFS paths are intentionally explicit: `hd_status` reports `storageBackend: "idbfs"`, with `threaded: false` only for the single-thread runtime. The production benchmark rejects either when it is measuring the primary Hachidori path.

## Import transaction

Each dictionary import follows one logical transaction:

1. `settings.html` sends the next local ZIP with `hd_import`, or the shared offscreen installer sends the next missing catalogue source's pinned archive URL.
2. The service worker transfers the archive to the offscreen document.
3. On the direct-OPFS runtime, the engine worker hands the archive to `import-worker.js`: a second Hoshidicts instance on the same OPFS root, which imports the Yomitan banks through the C++ importer into a fresh `/dicts/.hdw-generation-<UUID>/<folder>` root (the title, or for a title that is not one path component such as `Nico/Pixiv`, hoshidicts' `folder_name` of it: `Nico_Pixiv #c747f3db`) and is terminated once it has reported. A committed root is never overwritten in place, and the live engine keeps answering lookups from the committed generations throughout: `hdw_import` is one synchronous native call, so whichever instance runs it answers nothing until it returns.
4. The generated files are flushed to the storage backend before metadata can reference them.
5. Under the engine queue, the candidate's exact manifest path is strict-loaded, including disabled packages, before the service worker compare-and-set commits it. A replaced package is removed and the new generation added in place (`hdw_remove_dict`, `hdw_add_dict`, `hdw_set_dict_order`), so lookups wait for those few milliseconds rather than fail; the rest of the loaded set is untouched. A package already committed at its path that no longer loads does not block the candidate; see below.
6. Only a confirmed commit publishes the new dictionary count and generation. A refused commit unloads the new generation again and keeps the committed one; a failed import discards its root without touching the engine.
7. The engine re-reads authoritative state before garbage-collecting unreferenced generation roots. A root an isolated import is still writing is retained until that import settles.
8. The settings page renders success only after that reply.

The IDBFS runtimes (Electron's pthread engine and the single-thread engine)
have no isolated importer: two instances cannot share one IDBFS
store. There the archive is imported inside the live engine, whose loaded
dictionaries are mapped into the same 32-bit address space the importer needs,
so `runImportTransaction` unloads them first and reloads the committed set
afterwards. Its `installing` progress event carries `fallback: "memory"`, and
only then does the offscreen bridge refuse reads with `engine-mutating` until
the import settles; the reader shows *Dictionary update in progress* for those
lookups. `hd_status` from the bridge reports the import it is running as
`updating: { id, phase, fallback }` (`id` is the replaced package's, or null
for a new install; `phase` is `downloading` or `installing`), which the
Settings row uses to say *Updating…*.

Multiple selected local archives remain separate transactions. Settings runs
them sequentially, keeps an outcome for each file, and continues after a failure.
Before each one it waits while the engine starts or another change holds it
(an automatic backup's generation cleanup, another tab's import, a managed
update), polling `hd_status` with a backoff from 250 ms to 2 s for up to 30
minutes; the row says *Waiting for the previous import to finish…* meanwhile
(`dictionary-import-attempts.js`). A failed attempt is retried after that wait,
up to three attempts, but only while the library revision is unchanged: an
import whose reply was lost after it committed never runs twice. Memory, full
storage and engine-start failures are not retried. **Cancel import** ends a
wait at once and starts no further archive; an import the engine has begun
finishes and keeps its outcome.
Staging checks the returned memory mapping before copying archive bytes, and a
cleanup failure cannot replace the original write error. Native exceptions from
filesystem calls are decoded with the module's exception helpers; their storage
is released and the shadow stack restored before the module is used again.
Errors include the archive name and failed stage, with advice for memory or disk
quota failures, and the failed import report carries the same error as the reply.

A memory failure gets one reduced-memory retry after the failed transaction has
rolled back. Direct OPFS starts a fresh import worker with one importer thread
and stages the archive and any MDD resources on disk in its new, uncommitted
generation instead of keeping the input file in MEMFS.
Transferred bytes are read again before the retry and their length is checked;
the normal metadata review and commit revalidation still apply. The IDBFS path
reuses its intact input bytes and retries single-threaded. Failed rollback and
unknown commit outcomes are never retried, and a second failure stops the import
with explicit recovery advice. No archive-size limit is imposed.

The same picker and drop zone also take MDict files. Settings groups one
`.mdx` with the `.mdd` files named after its stem (`Dict.mdd`, `Dict.1.mdd`, …,
case-insensitively), sends them as one `hd_import` whose `resources` list the
MDD blob URLs, and reports a `.mdd` without its `.mdx` instead of importing it.
`resources` are accepted only on an ordinary local import of a `.mdx`. The engine
service stages a Yomitan ZIP at its fixed scratch name, but an MDX under its own
file name inside `/.hdw-mdx` with the MDD files beside it, because Hoshidicts
finds resource files as siblings of the `.mdx` stem and falls back to that stem as
the title; the directory is removed with the import. `hdw_import` decides the
format from the file's first bytes like the importer does: a Yomitan archive's
declared title is still read out of `index.json` and checked before the import,
while an MDict title comes from the engine's sanitiser, which yields one plain
path component, so only the post-import folder-name check applies to it. An MDX
package is otherwise ordinary: its glossaries are structured content converted
from the entry HTML, its MDD assets live under `mdict-media/`, and its revision is
`mdx import`. There is no interactive duplicate review for MDX files: a same-title
import replaces the installed package in place, as a re-import does.
The import report also says what a successful MDX import left out, as Manabitan's
MDict conversion notes do: `skippedRecordCount` (records in a corrupt `.mdx`
block; the readable entries still import), `unresolvedRedirectCount`
(`@@@LINK=` aliases that reach no entry), `missingResourceCount` (images and
styles the entries refer to that no chosen `.mdd` provides) and
`unreadableResourceCount` (`.mdd` resources in a corrupt block). A Yomitan ZIP
reports zeros. `wasm/bindings.cpp` copies them from Hoshidicts'
`ImportResult::warnings` and `normaliseReport` keeps them in the `hd_import`
reply; they describe that run and are not stored with the package, its state or
backups. Settings words each non-zero count as a note under the file's green
`Imported …` line (`mdxImportNotes` in `dictionary-import.js`); a note never
turns the import into a failure, and the final `#import-state` line counts the
files `with notes`. With audio off, a `sound://` link refers to no file, so its
file is not copied into the package.
Recommended installation uses the same offscreen runner from both Settings and
startup: either page attaches with `hd_setup_install`, and the run continues when
that page closes. `recommended-install-client.js` observes ordered progress and
reconnects after a quiet interval; linked Settings observes the host's runner
through Sharing. Both pages render the same byte/phase progress model. The engine
downloads catalogue-pinned archives directly and validates the final URL, title,
update index, revision, and defining capability before publishing source metadata.

If a compare-and-set result is unknown because both the commit reply and its readback fail, both the previous and candidate roots are retained. Revisioned manifest paths are authoritative on restart: the engine loads those paths and removes unreferenced generations rather than adopting them from disk. A committed package that no longer loads (missing or damaged files) is left out of the loaded set rather than failing every lookup: its row stays in the manifest, `hd_status.failedDictionaries` reports its `id`, `title` and load error, and Settings names it until it is re-imported or removed. Only packages a mutation introduces must load before they are committed. The IDBFS startup path also resolves imports left by the older `.hdw-import` protocol. The archive input itself is not retained.

Removal first loads the remaining manifest, then commits it, publishes the
new state, and finally garbage-collects the removed generation. The
`/dicts/.hdw-remove` handling remains only for recovery of dictionaries stranded
by the older removal protocol, including a legacy dictionary whose real title
was `.hdw-remove`.

## Automatic backup cycle

`automaticBackups` is a schema-versioned service-worker-owned index containing
at most `automaticBackupDays` records (a reader option, default 2), pruned when
the next record is written. Each record carries the same six-key snapshot and
lookup-statistics rows used by manual backup (a record written before word
status overrides existed has five keys and restores none), but references
committed immutable dictionary generation paths instead of copying their files.
Snapshot creation runs inside the background storage queue, captures its
timestamp after reaching that queue, writes the replacement index once, and
schedules `hachidori-automatic-backup` for 24 hours after the committed record.
Concurrent triggers share that serialized result. An absent key becomes schema
version 1; an unsupported future schema is left untouched.

The index is authoritative before cleanup. A refused metadata write performs no
generation deletion. A lost reply is successful only when exact readback matches
the replacement; an uncertain result retains all roots. After confirmed
replacement, cleanup is best effort. Every normal cleanup and restart asks the
service worker for roots referenced by both retained records and skips deletion
when the index or any record is invalid. Shared roots occur once on disk.

Settings lists valid records independently, so a corrupt newest record cannot
hide an older fallback. Automatic restore validates generation paths before any
filesystem read, validates the referenced files in place, and then uses the
manual restore transaction and explicit replacement confirmation. Open Settings
refreshes when the index changes and after a persisted page is restored.

Manual and automatic restores validate dictionaries independently of reader
settings. Missing, malformed or incompatible archived reader settings keep the
current reader settings and show a warning in the preview and success message.
Incompatible update settings likewise keep the current update schedule.
Compatible settings still migrate through the existing stored-options projection.
Dictionary selectors are pruned against the restored library before the same
atomic complete-state commit. Incompatible reader settings do not hide a retained
automatic backup or invalidate its protected dictionary roots.

Linking clears the local automatic-backup alarm and suppresses snapshots of the
host mirror while retaining the local index. Unlink restores the kept local
state before reconciling local snapshots and scheduling again.

With language profiles ([languages.md](languages.md) 17.2,
[backup format](backup-format.md#version-4-languages)), `readBackupPayload`
returns the installation's Japanese view (`extension/japanese-view.js`) as
the six-key snapshot, beside `profiles` with the complete options and
dictionary state and every other language's document, marks and lookup rows
(`profileBackupPayload` in `backup-state.js`). Archives become version 4,
automatic records keep the same three parts, and `hd_backup_auto_roots`
returns the packages of both parts. `prepareBackupProfiles` decides what a
restore keeps for this build's packs; the engine stages the archived
generations, compiles other languages' personal packages from their documents
into fresh generations (or, for an automatic record, validates the retained
ones in place), strict-loads the union, and `restoredBackupSnapshot` builds
the records the same transaction commits. `hd_backup_cas` checks them as a
backup again, with every language's document revision and count generation,
and writes them with each language's rows in one storage write. The engine
loads the restored profiles' packs before it publishes.

## Managed update cycle

The service worker derives managed candidates from `dictionaryState`, including
disabled packages. Recommended candidates use the source pinned in the built-in
catalogue; generic candidates need complete credential-free HTTPS index and
archive descriptors. These trust and schedule rules live in one native ES
module shared by the worker, engine, and Settings page.

**Check now** fetches each candidate's index and records `up-to-date`,
`update-available`, or `check-failed` against that package generation. It does
not download archives or change installed revisions. The refresh button in a
managed dictionary row's **Details** checks only that package and updates its
status and the Updates panel's one-dictionary summary. Both checks use
`hd_updates_check`; its optional `dictionaryIds` array selects packages, while
omitting it checks all managed packages. An empty array checks none. The row's
**Update** button installs that package; **Install updates** keeps the bulk flow.

![A managed dictionary row after checking for an update, with the refresh button beside Update](assets/dictionary-update-check.png)

The global Off/hourly/daily/weekly/monthly setting is the
default; each managed package can inherit it or choose its own interval or Off.
One nonperiodic Chrome alarm targets the earliest package due time and
automatically installs available revisions, including those for disabled
packages. Explicit package intervals work when the default is Off. See
[update schedules](update-schedules.md) for due-time and reconciliation behavior.

`dictionaryUpdates` carries a monotonic revision shared by schedule and
last-checked writes. Settings debounces schedule edits for 150 ms and sends one
revision-checked save at a time. It adopts only newer committed settings from
initial reads, storage events and replies; queued edits advance through their
own save's revision. A conflict or lost reply retains the draft for explicit
retry or discard. The schedule control stays disabled until a committed revision
is loaded, and queued drafts remain visible in the navigation status. Retrying an
already committed schedule reconciles the alarm
without another storage write. Alarm work never holds the storage-write queue.

An install carries the checked package ID, generation path, installed revision,
source descriptor, check time, expected remote revision, and selected archive
URL into the engine mutation queue. Recommended archives remain
catalogue-pinned; a generic index may select a different credential-free HTTPS
archive URL. The engine validates the response's final URL and generated index,
then revalidates the complete fingerprint at the commit snapshot. The fresh
generation and its `up-to-date` status are published in the same package CAS;
an ordinary reimport clears generation-bound check state. A stale check or
failure status is applied only while its captured fingerprint still matches.

The background storage queue is not held while the offscreen engine downloads,
imports, or commits. Presentation-only edits may advance state during that work,
so the engine cleans generations against the latest authoritative package paths
after publication. A title collision, changed fingerprint, wrong archive
revision, or failed import leaves the working generation loaded and reports the
failure without publishing the candidate.

## First-run setup

`chrome.runtime.onInstalled` with `reason === "install"` is the only entry to
onboarding. Inside its serialized storage queue the service worker seeds the
values that are still absent in one write, then opens one `startup.html` tab
only when it created the setup record. Chrome reports `install` again on every
launch for an unpacked extension loaded from the command line, so the absence
of that record, not the reason alone, identifies a new installation.
[Overlay mode](overlay-mode.md) skips this path and only seeds the initial
options on worker start, when an unlinked profile that never chose a lookup mode
also gets the overlay's hover default.

- `setupState`: `{ schemaVersion: 1, revision, startedAt, stage, completedAt,
  dictionaries, anki }`, where `stage` is `welcome`, `dictionaries`, `anki`, `practice` or
  `complete`, `dictionaries` holds `{ outcomes, totalSeconds, continued,
  selectionsApplied, recordedRuns }` and `anki` is `null` until the Anki stage
  settles once as `{ status, detail, model, deck }` with `status` one of
  `configured`, `already-configured`, `unavailable` or `needs-attention`. A
  configured outcome names the model and deck and carries no reason text; the
  other two carry a non-empty reason and no names, so no view can render an
  empty or absent one.
  The worker owns every write. `hd_setup_cas` accepts
  `{ baseRevision, stage, continued? }` from the exact startup page URL only,
  answers a stale base revision with a conflict and the current state, refuses a
  stage that is not later than the current one, records `completedAt` when the
  stage becomes `complete`, and records `continued` when the user leaves the
  dictionary stage with an incomplete set.
- `options`: the first-install preferences (`showCompactDefinitionSummary: true`,
  `compactDefinitionSummaryCount: 2`) at revision 1. The `reader-options.js`
  defaults are unchanged, so an extension update never alters an existing
  user's popup, and a later edit through the ordinary revisioned options write
  is the value that persists. Anki settings contain an ordered
  `anki.templates` list; the first Template is also projected through the
  legacy flat Anki fields. `customButtons` contains ordered link or Anki
  actions, while `customLinks` is its link-only compatibility projection.
  Each field-template value is opaque user text: Settings offers marker
  suggestions through an editable combobox, but storage, Template switching,
  backup/restore, linked projection and note generation retain the exact
  string without trimming, canonicalizing or deduplicating it. See
  [Custom buttons and Anki Templates](custom-buttons-and-templates.md).

New installations begin at `welcome`, which discloses local page processing,
lookup statistics, publisher downloads, configured Anki metadata discovery, optional
pronunciation sharing and mining. **Start setup**
uses the ordinary revisioned stage write to enter `dictionaries`; automatic
downloads and the later Anki check wait for that successful write. The worker
also refuses startup's downloads and Anki checks while the stored stage is
`welcome`. Explicit installation in Settings works independently of onboarding.
**Set up manually** advances directly to `practice`, where an empty
library links to Settings without downloading or checking Anki. The
[privacy policy](privacy.md) in the repository is linked from setup and Settings.

Previously stored setup stages are preserved, so an accepted or existing run
resumes through the same installer attachment path without asking again.
Extension updates, browser starts and service-worker restarts only run
`warmUp()`; they cannot reopen setup or reset preferences. Setup state is not
part of a backup: it describes this installation's onboarding, not user data.

`startup.html` links the shared `render/reader.css` palettes and `settings.css` for typography, controls,
focus rings and reduced-motion rules, and adds only layout in `startup.css`. The
same `applyPageTheme` helper used by Settings applies the saved popup theme on
initial options load and each newer options revision. Before nearby Sharing
discovery, startup checks the current Sharing status with Settings' shared
eligibility rule: a hosting or already-linked installation never probes itself.
The page reads `setupState`, `dictionaryState` and `options` from storage, adopts
only newer revisions from storage events, and renders one card per stage under
a **Dictionaries → Anki (optional) → Try it** indicator (`aria-current="step"`). Continue
and Finish send `hd_setup_cas` with the revision the page rendered; a conflict
adopts the newer state and reports it in the card's live region, unless that
state has already reached the requested stage — a second tab making the same
move is the move this page asked for, not a failure — and a storage
event that arrives while a write is in flight renders once with the reply. A
stage change moves focus to the card heading; an inventory or progress update
keeps focus on the control that had it. Dictionary rows and their progress
elements remain mounted while their text and values change. The practice scene
also stays mounted across same-stage updates, preserving reader ranges, popup
anchors and Note drafts. Heading changes and settled dictionary outcomes are
announced; bytes and countdown ticks are not live announcements. Finish records
completion and closes the tab; if closing fails, a completed view stays readable
with its Settings link. Settings shows **Resume setup** in its sidebar while
`stage !== "complete"`, so closing the tab loses nothing.

### Dictionary stage

The offscreen document owns recommended installation for both startup and Settings. `setup-installer.js`
runs one sequential batch at a time: for each requested catalogue source it
rechecks the committed inventory through `hd_state_read` (a source installed
meanwhile is **Already installed**, never imported twice), waits for the engine
to be ready and idle, and dispatches an `hd_import` through the same admission
and mutation lock as a relayed request. That import carries only `sourceId`
and the catalogue-pinned `archiveUrl`; `prepareImportRequest` accepts this
remote first-install shape beside the managed-update one, `fetchImportArchive`
still validates the response's final URL, and the commit path applies the
unchanged recommended-source checks. The engine streams the body into its
filesystem and reports `downloading` progress about ten times a second with
the received bytes and a `totalBytes` that is set only when `Content-Length`
is present and no `Content-Encoding` makes it incomparable, then one
`installing` phase, because `hdw_import` is a single native call without a
progress callback. In the threaded engine these reports travel over a
fire-and-forget `engine-progress` worker channel; the compatibility engine
calls the sink directly. **Installed in X seconds** is reported only from the
import reply, which follows the strict load, the CAS commit and generation
cleanup. A run that meets another mutation's lock waits for the engine to go
idle again instead of failing the row, and rechecks the inventory after that
wait: a source Settings committed meanwhile settles as **Already installed**
rather than being downloaded and imported twice.

Startup and Settings attach with `hd_setup_install`, relayed by the service
worker for those extension pages (or a linked Settings request), and receive the current run
snapshot: an active run is returned to every requester, so a reconnecting page,
a duplicate tab or a restarted worker cannot start a second batch. Live rows
follow `hd_setup_progress` broadcasts that name the run and carry a sequence;
the page adopts only newer events for the run it attached to. Every catalogue
source without a recorded outcome is requested, so a missing one installs by
itself and an installed one is recorded as already installed — which also gives
a package whose commit outlived the installer that made it its durable outcome
and its first-install selection. A source whose recorded outcome is a failure
but which the current inventory holds — the user installed it from Settings
after the automatic attempt failed — is requested the same way, so the
installer records it as already installed without importing anything and the
stale failure no longer holds up the complete result. A failed source that is
still missing, or one removed later, waits for **Retry missing dictionaries**,
which requests only the missing ones; a request
the worker does not answer is reported once with the same Retry, never
re-requested on a timer. A run does report at every phase change and about ten
times a second while a body arrives, so a longer silence means the offscreen
document that owned it is gone: the page then observes the installer again with
an empty request, which starts nothing. A live run answers with its own
snapshot and keeps the progress the page already applied; a replacement
installer answers with an empty, finished one, and the sources without a
recorded outcome are requested once more instead of leaving a screen that can
never change. The installer records every outcome and each run's summed
installation duration through `hd_setup_record`, which the worker accepts from
the offscreen document only. A run in which startup participates updates its
onboarding record; a Settings-only run leaves onboarding intact. Both apply
initial dictionary selections, including on an overlay installation without a
setup record. A row settles only after that record is acknowledged: a lost
reply or a restarting worker makes the installer resend the same record with
backoff, and records are idempotent per run (`recordedRuns`), so a duration
whose reply was lost is confirmed rather than counted twice. The last row's
record carries that installation duration with the outcome, so a document terminated
between the two can never leave every outcome settled with the run accounting
missing, which nothing could reconstruct. Outcomes replace
earlier ones, installation durations begin at the engine's `installing` phase
and accumulate into `totalSeconds`, and a
committed Jitendex or Bee's entry settles its first-install selection once
(`compactDefinitionSummaryDictionary` and the term-route
`kanjiClickDictionary`) while that option is still Automatic, through the
revisioned options write. Installation-local `recommendedDictionarySelections`
remembers consumption independently of onboarding, adopting an existing setup
record's consumed selections on first use. Each catalogue entry's `firstInstallOption` declares
that option; `setup-state.js` owns only how its value is built from the title. That entry is located by the same catalogue identity
the installer uses — stored source ID or exact update index — so a package
imported by hand or carried in from another profile settles its selection from
its own committed title. **All dictionaries installed in X seconds** is
rendered only when the current inventory holds every catalogue source and this
setup installed at least one of them; a profile that already carried them all
reads **All dictionaries are already installed**. Either result advances to
Anki immediately. If both automatic writes are refused, the result keeps an
explicit **Continue now** instead of saving again by itself. The page explains
that installation continues after closing the tab and can be resumed from
Settings. **Continue setup** with missing sources
records `continued: true`. Only settled outcomes are announced, never bytes.

![Automatic installation with a held download, light palette](assets/startup-installing.png)

![Automatic installation with a held download, dark palette](assets/startup-installing-dark.png)

### Anki stage

Settings → Anki also exposes **Find existing setup** for later recovery and
overlay installations. Its explicit `hd_anki_setup` request uses the same
read-only detection/verification as startup, without reading or writing an
onboarding outcome. An unavailable result can be retried after opening Anki.
Settings applies a new proposal only while the Anki draft it checked is still
current, using its ordinary revision-checked options save; saved mappings are
verified and preserved. Connection refresh remains the lighter metadata check.
While linked, Settings first commits any pending Anki draft to the host and the
host runs both checks from its saved mapping, URL and API key; no client
endpoint or mapping is admitted by the sharing request.

After the welcome disclosure and **Start setup**, the Anki stage checks for an
existing mining setup by itself. The startup page
asks the worker once with `hd_setup_anki`, accepted from the exact startup page
URL only and answered outside the storage queue, so a read-only AnkiConnect
conversation never holds up a commit. Duplicate startup pages share the one
detection in flight, and a settled outcome is returned to every later caller
without asking Anki again.

`anki-setup.js` holds that discovery, and it only reads. `modelNamesAndIds`
names the candidates: a model qualifies when a supported family (Senren, Lapis
or Kiku) leads its name and ends at a word boundary, so `Kiku v2` and
`Lapis-1.4` match while `Kikuchi` and `My Kiku` do not. Each candidate's
`modelFieldNames` must satisfy the same preset mapping Settings would apply
(`applyAnkiPreset` and `resolveAnkiTemplates`, validated through
`ankiAvailability`), and that mapping must cover the family's core — the
expression, its reading, the sentence and a definition body — so a namesake
that happens to carry one recognised field is dropped rather than adopted. `findNotes mid:<id>` counts each
surviving candidate's distinct notes and the unique maximum wins; a tie, an
unused note type or no candidate at all is a **needs-attention** outcome with
the specific reason. The winner's deck is chosen the same way from
`findCards mid:<id> -deck:filtered`, `getDecks` and `cardsToNotes`, so
temporary filtered decks are excluded and the deck holding the most distinct
notes wins. No write action is ever issued: nothing in the collection changes.

The package-facing preset contract is checked independently against the
complete Kiku 2.1.0, Lapis 1.7.0 and Senren 5.1.0 APKG schemas. The bounded
read-only extractor and weekly pinned/latest workflow are documented in
[Anki note-type compatibility](anki-note-type-compatibility.md). Schema checks
cover field identity, order, values, overwrite modes, blanks and markers; they
do not execute card templates or prove rendering and media playback.

The worker records the outcome, and for a `configured` proposal it saves the
model, deck and resolved field templates through the ordinary revisioned
options write in the same storage write as the setup record. A mapping the user
already had is never replaced and is checked rather than assumed: instead of
proposing anything, `verifyAnkiSetup` reads the note types, the decks and that
model's fields and applies the shared `ankiAvailability` rules, so a complete
mapping is **already-configured** and a half-made one — choosing a note type in
Settings clears its fields — is **needs-attention** carrying Anki's own reason
(for example *Map the first field, “Front”, before adding notes.*). A saved
mapping that could not be checked at all is not claimed to be set up: the
connection's own reason is recorded and the mapping is left untouched. The latest options are read again inside that write: a mapping the user changes
while the check runs makes that check stale, so the write is abandoned and the
mapping now stored is checked instead. A proposal is saved only while the
mapping it was derived from is still the one stored, and a mapping that keeps
changing across three passes settles as **needs-attention** saying so rather
than recording a result for a mapping that no longer exists. A connection that does not answer or
times out is the ordinary **unavailable** outcome; any other failure keeps its
own reason. The page renders the settled outcome as one sentence with a link to
the Anki section of Settings, and that outcome moves setup to the last stage by
itself and stays readable there. A request the worker does not answer is
reported once with **Retry** beside **Continue setup**; the page never re-asks
on its own. If the worker's saved outcome still arrives around a lost reply,
that authoritative outcome retires only the stale request error. Anki is
explicitly optional. **Continue now** is available during the check; its
eventual reply adopts the latest recorded stage without moving the user back.
A failed connection says **Anki isn’t connected**, rather than claiming Anki
is absent. A successful automatic configuration keeps each of
its three progress steps visible for two seconds. The chosen model appears on
the first step and the chosen deck on the second as that staged result is
displayed. Every settled outcome remains for three seconds before setup
continues to practice.

![Configured card followed by the selected deck during automatic setup](assets/startup-auto-anki.png)

![The final step after an absent Anki, light palette](assets/startup-ready.png)

![The final step after an absent Anki, dark palette](assets/startup-ready-dark.png)

![The final step after an automatically configured Anki, light palette](assets/startup-anki.png)

![The final step after an automatically configured Anki, dark palette](assets/startup-anki-dark.png)

### Practice and saved pages

`startup-practice.js` supplies the **Try it** scene and a Japanese passage about
a street like those shown in the backgrounds. The scene and Design preview share
`visual-novel.css` and the repository owner's supplied artwork, preserved
unchanged. Its sources and copyright declaration are recorded in
[asset ownership](asset-rights.md). The longer practice passage has a readable
dialogue surface that grows with its text at narrow widths.

The practice view loads the reader once after proving the exercise can be
answered. `reader-page.js`, which the search page shares, takes the complete
dependency order from the manifest's
`content_scripts` entry through `chrome.runtime.getManifest()`, skipping only
`reader-options.js`, which the startup module already loaded. This includes
new reader dependencies without maintaining
a second static list. `content.css` comes with the page; no reader scripts load
during the dictionary or Anki stages. Script loading also waits for the reader's
`HDReaderReady` promise: its initial dictionary/options snapshot must be adopted
before the automatic selection, or that late snapshot could invalidate the
example lookup immediately after it starts. Hover instructions follow
the active mode and activation key. The **Look up 辞書** button focuses the
sentence, selects that word and invokes the reader's explicit selected-text
command through the reader readiness API, so it also works from the keyboard
without pretending the user held an activation key. When the final step first
becomes answerable and the reader is ready, the page invokes that same command
once to demonstrate the lookup immediately. The button appears only when that
exact selection can be answered. All exercise lookups use ordinary
runtime messages, the installed dictionaries, WASM, popup renderer and styles.
No sample result is substituted. Among extension pages the reader permits only
this extension’s `startup.html`, with either no fragment or the native skip
link's `#setup-heading`, and the search page's `search-frame.html`
([Search page](#search-page)).
Query variants, unknown fragments, Settings and the
static design preview remain excluded. The skip handler focuses the heading
directly; a fragment created before it attaches still works after reload.

![The final step immediately showing its real dictionary lookup](assets/startup-auto-lookup.png)

The shared `visual-novel.js` picks one of six local images at random when each
scene is created. A small **Next background** arrow cycles through them and
wraps to the first. It changes only the scene background and dialogue colors,
keeping the passage and Design popup mounted; no selection is stored. Images
load as selected. The startup arrow can retain keyboard focus while the reader
looks up the dialogue; ordinary page controls still pause hover. Pointer clicks
outside the real popup retain its usual dismissal behavior.

The startup passage's opaque surface follows the light or dark scene palette
so its text stays readable on every background.

![The production practice scene with dark dialogue and its next-background arrow](assets/startup-carousel-dark.png)

Before inviting a lookup, the page probes **辞書** with the reader's selection
payload: the word's length and a full matched-text result. If it misses, the
page probes the actual displayed passage with ordinary `hd_lookup` requests
from successive character offsets, using the reader's configured scan length
and stopping at the first hit. A hit on another passage word keeps the exercise
and reader available, while hiding the unanswered shortcut and omitting it
from the instructions. No result is
substituted into the popup. The answer belongs to the engine-visible library:
each package's identity, title, revision, persisted generation path, enabled
state and term count, together with the lookup options sent by the probe.
Changing those retires the invitation and probes again; group-only and
presentation writes preserve the result and the connected scene. Turning
lookups off or removing every enabled term dictionary also retires an in-flight
probe. A library that cannot answer any word in the passage gets a dictionary
recovery link rather than an invitation. The heading reflects the current
readiness: add a term dictionary, enable an installed term dictionary, turn on
lookups, wait for the probe, or try the working exercise. Recovery uses a
prominent action to the relevant Settings section; **Finish setup** stays
available. The practice controller and page share this readiness decision.

A dictionary mutation can refuse lookups while publishing or cleaning up a
generation. The probe waits for `hd_status` to report a ready, idle engine and
then retries. Recoverable status failures are polled too, since polling drives
the engine's reload recovery. A failure that is still loading does not exhaust
the retries. An unreachable engine, repeated idle status failures or repeated
idle lookup refusals leave recovery and the mode-appropriate instruction for
reading on another webpage. The optional file-access controls and Finish stay
available while checking, after a miss and after an engine or reader failure.

Pronunciation uses the existing audio controller and offscreen player. The
worker routes startup playback feedback through extension runtime messaging,
since `tabs.sendMessage` targets content scripts. Before routing it, the worker
checks the current operation, Chrome-supplied document owner and offscreen
sender; the controller accepts only its active random request ID. Ordinary
webpage playback keeps its document-directed tab route.

The Anki outcome remains above the exercise. **Finish** and **Open Settings**
are available without performing a lookup. If no enabled term dictionary is
available, the page offers dictionary recovery; if lookups are disabled, it
links to Reading settings. A reader load failure offers reload or Settings.
These states do not prevent completing setup.

`local-file-access.js` shares the optional **Read saved pages too** controls
with **Settings → Reading**. It queries
`chrome.extension.isAllowedFileSchemeAccess()` before displaying the request
and shows **Local-file lookups enabled** only after Chrome reports access.
**Open extension settings** opens only
`chrome://extensions/?id=${chrome.runtime.id}` in a new tab and leaves the
instruction to turn on **Allow access to file URLs** and return. Opening the
details page grants no permission. The controller rechecks on page load,
visibility return and `pageshow`, ignoring superseded replies; returning with
access still off leaves the request available. Chrome can close extension tabs
when the switch reloads Hachidori. The instructions explain how to reopen
**Extension options** from the details page and choose **Resume setup**; the
existing persisted setup stage restores the exercise. This does not add another
automatic activation route. **Not now** dismisses it for the
current setup page and returns focus to Finish, without marking setup
incomplete. The bundled extension-page exercise never needs file access.

![Dictionary practice and the optional saved-page prompt, light palette](assets/startup-review-after-practice-desktop-light.png)

![Dictionary practice and the optional saved-page prompt, dark palette](assets/startup-review-after-practice-desktop-dark.png)

[The UI review](history/startup-ui-review.md) records before/after comparisons,
narrow layouts and the distinction between controlled screenshot states and
the real dictionary lookup checks.

## Hover activation and popup ownership

The reader has one live `hoverEnabled` switch and `lookupMode` (`hover`,
`activation` or `activationSticky`). The default follows Yomitan: hold the
activation key, Shift by default, and hover; the popup then stays open after the
key is released. `activation` instead closes the popup on release, and `hover`
scans without a key. `reader-options.js` translates legacy
`modifier` values into the canonical mode/key on read and accepts old Settings
patches through the same revision CAS. Explicit modern fields win, and selecting
No key does not erase the remembered key. Canonical writes contain no competing
modifier policy. Letters, digits, punctuation, named browser keys and F1–F24 are
supported; browser/OS-reserved keys remain subject to their native behavior.

Settings → Reading → Activation shows these stored fields the way Yomitan's
Scanning settings do. **Enable lookups** is `hoverEnabled`, the same switch as
the toolbar's Japanese lookups and the toggle shortcut. The **Activation key or
button** picker lists **No key** first: it writes only `lookupMode: "hover"`,
and a key writes `activationKey` with `activationSticky` or `activation` as
**Keep the popup open after releasing the key or button** says. That switch is
hidden for No key and on when a key is chosen again. **Hover scan delay** is
shown for No key, and **Definition hover delay** while Child popups also follow
the page.

The activation input can also be the middle, Back or Forward mouse button,
stored as `MouseMiddle`, `MouseBack` or `MouseForward` in the same
`activationKey` option; Yomitan's bit-index names such as `mouse2` are not
accepted. The picker lists the buttons above the keys, and **Press to set**
records the next key or supported button pressed anywhere on the page; the
primary and secondary buttons and unlisted keys are reported by name and not
saved. The reader derives a held button from `MouseEvent.buttons` on every
mouse event, so a release the page never saw ends activation at the next move.
A press scans at once, moving while the button is held keeps scanning, popup
definition text opens nested lookups, and release follows the mode as a key's
does. One fixed rule stands in for Yomitan's *Prevent secondary mouse button
actions* switches: over content the reader scans (text a primary press could
select, or popup definition text) the scan press is cancelled, so it starts no
autoscroll, and a Back or Forward release is cancelled, so it does not
navigate. Its `auxclick` is cancelled only when the press was on a word the
reader looks up, so other links still open in new tabs. A press on a popup link
is never a scan press. A scan button gates child popups exactly as a key does:
with No key and Child popups set to hold it, only a press over a popup is a
scan press, and page presses keep their ordinary meaning. Otherwise No key and
keyboard keys are unchanged, including a middle press closing the popup.

A phone has no hover and no key to hold, so a finger's tap is its own
activation (#782), as in Yomitan. Whatever the lookup mode, key and Hover scan
delay say, a tap on a word looks it up at once, a tap on the word already shown
keeps its popup, and a tap on anything else dismisses the popups as a click
does; a tap on a word in a popup's definitions opens its child as Child popups
→ Click does. A tap is a primary touch pointer released within 10 pixels on
screen of where it went down, with no second finger and no `pointercancel` (the
browser taking the touch to scroll or zoom). The distance is CSS pixels times
the pinch-zoom scale: a phone shows a page with no viewport tag zoomed out, and
there a finger's few pixels of wobble span many CSS pixels (#809). The reader
takes it from `pointerup`, which arrives even on pages that cancel their touch
events. The mouse events and click a browser derives from the tap come after it
and would cancel the lookup as a press on text and dismiss it as a click, so the page's mouse
handlers ignore input while the latest pointer is a finger; a mouse's next
`pointermove` gives them back. A tap in a text field focuses it for typing and
looks nothing up. A long press still selects text natively: a press that leaves
a new selection is not a tap, and the selection lookup takes it from there.

Pointer movement is coalesced into one scan on the next timer turn at the
pointer's latest position. **Hover scan delay** (`scanDelayMs`, 0–5,000 ms)
is an opening delay for lookups that need no key: with No key, a word is
looked up once the pointer has rested on it that long (#502). It is 0 by
default, which keeps immediate lookups; 150–250 ms skips words the pointer only
passes over. The dwell belongs to the resolved word and its popup level, not
to a stationary pointer, so moving within the word never postpones it; moving
to another word restarts it. When it expires the pointer is scanned again and
the word is looked up only if it is still the one there, so text that changed
under a resting pointer waits for the next move. A cancelled dwell sends
nothing, so lookup counts and autoplay follow executed lookups only, and the
current popup and a Note draft are untouched while a dwell runs. A held
activation key or button, a click, a dictionary link, and a selection or
keybind lookup never wait, and a key pressed over a stationary pointer scans
at once. The never-adjustable `hoverDelayMs` key removed in #401 is still
dropped from older records and backups rather than read as the new delay.
The hide/transfer delay defaults to the
existing 160 ms, with the pinned source's 0–5,000 ms range. It is one global
setting, not a per-dictionary policy. Zero hide delay dismisses immediately.

Words in a popup's definitions follow `lookupMode` by default
(`definitionLookupMode: "inherit"`). Reading → Activation → Child popups can
instead ask for the activation key (`activation`) or a click (`click`) there,
whatever the page uses, so a No key reader can move over, rest on and scroll
long definitions without opening children. The key choice names the remembered
`activationKey`, which No key keeps. With the key, definition text is scanned
only while it is held, a press over a resting pointer opens that word's child
and release keeps the child. With Click, a primary click on a word opens its
child after the press has retired the previous one; a press that travels 3 px
or more, a selection in the popup, and clicks on links, buttons or disclosure
summaries look nothing up. A click child loads like a link child, so pointer
movement does not cancel it. Dictionary links, clicked kanji, the depth limit and
protected Note drafts behave the same in every mode. The option is kept local to
a linked overlay.

Unmodified definition scanning waits for the hover scan delay too, unless
**Definition hover delay** sets its own (#503), so page lookups can stay
immediate while children wait, or the reverse. `definitionScanDelayMs: null` is
**Same as page delay** and keeps following later page edits; a custom value,
0 included, is used as set. It applies at every popup depth and only to
opening children by hover, not to popup dismissal or nesting depth; a
key-gated, clicked or linked child never waits. The page and its panes share
the one dwell: leaving a pane, an ancestor press, Escape, Note editing, an audio
chooser change and an option change cancel it. Both delays are kept local to a
linked overlay.

Glossary scanning continues when a disclosure, link or action button keeps
focus. Editing fields and protected Note drafts still pause scanning. Internal
dictionary links look up their complete target and start with all dictionaries
visible; Back preserves the parent popup's selected tab.

Disabled readers do not create pointer scan timers. Activation-gated readers
remember the pointer but do not scan or schedule until the key is held. Modifier
flags handle entering a tab while holding Shift/Control/Alt/Meta; a printable
key's physical code pairs its release even when Shift changes its character.
Repeated keydown is ignored, including Escape: a fresh Escape closes Note first,
then a separate press closes the popup. No page key is captured for activation.

Key release, target/window departure, outside click, Escape, blur and scroll
cancel delayed or unfinished pointer work immediately; the hide delay only
retains an already-rendered popup for transfer. In `activationSticky` a rendered
popup ignores key release, pointer movement without the key and an empty scan;
outside click, Escape, a failed lookup or a new lookup still close it. Its
rendered children likewise outlive pointer movement through the chain (see
[Definition popup chains](#definition-popup-chains)). Same-candidate hover,
popup entry, keyboard focus and Note editing preserve the current view.
Dispatching a different
valid pointer candidate retires the previous popup, matching the pinned reader's
`queueLookup` prune-before-send behavior: an obsolete view cannot accept a Note
or resume expired glossary/media callbacks. Interaction-only settings changes do
not invalidate current rendered resources; result-affecting settings still do.
Hidden retirement clears the DOM and owners immediately without a redundant
scroll reset; every visible term, kanji or notice render still resets scrolling.

As in Yomitan, leaving the tab, the window or the browser closes nothing in any
lookup mode (#432). A window departure only forgets the pointer, so the next
move applies the mode's usual rules, and a blur only releases the activation
input, ends a selection drag or a resize and cancels unfinished work. The popup
chain, its scroll positions and tabs, and a Note draft with focus in it wait
for the reader's return. A blur that leaves `document.hasFocus()` true moved
focus into one of the page's own frames, same-origin or cross-site, which is a
click outside the popup and closes it. A popup inside a frame cannot tell a
click on its parent page from leaving the tab, so, as in Yomitan, it stays
until it is closed or replaced from within that frame. In [overlay
mode](overlay-mode.md) the host's click-through and focus changes produce that
blur and window departure, so there a blur closes nothing either and keeps a
drag or held scan button (#403).

**Hide popup on cursor exit** ports Yomitan's option of that name, off by
default, with its own 0–5,000 ms delay (160 ms by default). It works in every
lookup mode, including `activationSticky`. A pane's `mouseleave` for the page,
an iframe or outside the window starts one exit timer, which is not restarted;
moving between overlapping panes is not an exit, and a pointer resting in a
connecting corridor stays inside until the transfer check finds it outside.
Re-entering any pane, a new lookup, or scanning the popup's own word again
cancels the timer. When it fires the whole chain hides unless a Note draft or
pending append, an open audio menu or `:focus-visible` keyboard focus protects
it; the focus Chrome leaves on a clicked button does not. A popup the pointer
never entered and an exact-selection lookup stay as before.

Disabling explicitly closes even a focused popup or Note draft, while an already
dispatched Note append finishes its transaction without reopening or refreshing
the disabled reader. Settings changes reach existing tabs and persist through a
full browser restart without reloading the engine.

![Enable lookups, the Activation key or button picker with Press to set, the keep-open switch and Child popups in Settings](assets/reader-activation-settings.png)

![Hide popup on cursor exit and its Delay in Settings](assets/reader-cursor-exit-settings.png)

### Keybinds

`options.keybinds` copies yomitan-gsm's hotkey entries exactly: `action`,
`argument`, `key` (a `KeyboardEvent.code`, `WheelUp`/`WheelDown` for a wheel
step, or `null` for modifiers only), `modifiers`, `scopes` and `enabled`. Only
actions that map onto existing Hachidori behaviour are offered. Close, entry
and dictionary navigation, Back and Forward, Add note, View notes, Play audio,
Play audio from source, Scan selected text, Scan text at selection and Toggle
option are available, and Hachidori's own Toggle word highlights, in the page scope, which
shows or hides [word highlighting](#word-highlighting)'s marks in a frame, and
Mark word as known and Ignore word, which [set the current entry's
word](#mark-as-known-and-ignore) for those marks and have no default key. The
defaults are Yomitan's keys for those actions: Escape,
Alt+PageUp/PageDown (three entries), Alt+ArrowUp/ArrowDown, Alt+Home/End, Alt+B,
Alt+F, Alt+E, Alt+P and Alt+V. Two rows follow them, Alt+WheelUp/WheelDown (one
entry): Yomitan's popup moves one entry per Alt+wheel event outside its
hotkeys, so here that gesture is an ordinary binding.

Several Yomitan actions are omitted because Hachidori has no matching feature:

- profiles
- the search scope's Focus search box, which the [search page](#search-page)
  does itself on Escape
- card-format arguments
- copying the host selection, which the in-page popup never needs
- caret scanning inside editors

The content script matches a keydown's physical code and exact modifier set as
Yomitan's `HotkeyHandler` does. The first enabled binding in scope that handles
the key prevents its default. Unmodified or Shift-only character keys stay with
a focused text field. Yomitan also takes every auto-repeat, so holding
Alt+ArrowDown keeps moving between entries; here an auto-repeat runs only the
entry and dictionary moves, and every other action still ignores it.

A wheel step over a popup is matched the same way, with its vertical direction
as the key (including Chromium’s horizontal Shift+wheel events), and acts on that popup rather than the deepest one, as Yomitan's
per-popup wheel handler does; wheel steps over the page stay with the page. One
notch presses the binding once, whatever its delta. A touchpad sends many small
steps instead, so steps in one direction with the same modifiers, each under
100 ms after the last, are one gesture: it presses the binding when it starts
and again for every further 100 px of travel. A handled step is cancelled before
it reaches anything else in the popup, so the pane does not also scroll and page
wheel listeners never see it. An unhandled step keeps the popup's own wheel
isolation, and Ctrl+wheel stays with the browser unless it is bound.

Yomitan's popup scope means a popup that has focus. Hachidori's hover popup never
takes focus, so here the popup scope means a popup is open or its lookup is
pending. The page scope applies anywhere. The search scope is the search
page's own keys ([search history](search-history.md#keys)): Up and Down walk
its box's history, and in its searched text the arrows move the cursor and
Enter runs Add note, while Advanced → Search history is on. Its default rows
are the plain arrows and Enter, and a keybind list saved before the scope
existed gains them when read. Settings offers the scopes Yomitan's
controller offers for each action. Toggle option adds the page scope, because no
popup exists while lookups are off.

Close keeps the reader's Escape order and event handling. A key press acts on the
deepest visible popup. As in Yomitan, the current entry starts at the first entry
and changes through navigation or a click on an entry. It also changes when
scrolling changes the result the popup's header shows (below). Navigation reveals
later entries through the existing Show more control. Entry navigation scrolls the
target's own header just under the popup's header. Dictionary navigation moves
from the leading visible glossary card to the next or previous card from another
dictionary. It retains the last destination while the scroll position is unchanged,
so short cards remain reachable at the bottom of the pane. A manual scroll,
entry move, or click resets that destination; scrolling away from the clicked
entry recovers from the visible cards.
![Dictionary navigation through short cards at the scroll limit](assets/issue-753-navigation-B.png)

Add note, View notes and Back click the current entry's existing buttons, so
duplicate and disabled behavior is unchanged. Forward reopens the view the last
Back left ([clicked-kanji navigation](#clicked-kanji-navigation-and-back)).
Back without a Back control and Forward with nothing ahead leave the key to the
page. Yomitan's popup takes Alt+B and Alt+F even then, because its history
handlers return nothing, which its `HotkeyHandler` counts as handled. With the
popup scope meaning an open popup, doing the same here would take Alt+F, which
also opens Chrome's menu on Windows and Linux, whenever a popup shows. Audio
replays without the click toggle, or plays the first choice from the selected
source. Toggle option writes one boolean through the revisioned options CAS.

The Default popup's header shows the result being read: the last result whose
own header has scrolled above the definitions, or the first result (#488). In
Yomitan every entry's header scrolls with its entry; Hachidori's header stays
where it is, so the shown result's own headword and action row move into it,
the same bound nodes, and the first result's stay there hidden. The emptied
header keeps its height, so no definition moves. The header's Anki,
pronunciation and custom Anki buttons, the personal-dictionary prefill and custom
links then act on that result. A scroll event or a layout pass reads at most a
few header edges. A Note form, a pending personal-dictionary save, a child popup
or a focused custom Anki button holds the header until it is released. Keyboard
focus on a control that leaves the header moves to the incoming result's Anki
button, if the Anki button had it, or else its pronunciation button. Bundled
renderers other than Default keep each header with its entry.

The Keybinds section edits the list like Yomitan's key field: a key press
replaces the modifiers, a non-modifier key replaces the key, and plain Tab still
moves focus. Turning the wheel with a modifier held over the focused field
records that wheel step; a plain wheel still scrolls Settings. Each row has
Clear, Reset (the action's first default binding) and Remove. The section also
has Add and Reset keybinds to defaults.

Yomitan's native browser shortcuts are manifest `commands` for the features
Hachidori has:

- Turn lookups on or off, suggested as Alt+Delete like Yomitan's
  Toggle text scanning.
- Open Hachidori settings, unassigned.
- Yomitan's three ways to open the [search page](#search-page): in a new tab,
  suggested as Alt+Insert like Yomitan's, in the current tab and in a popup
  window, both unassigned.
- One unassigned command for each popup keybind action that needs no chosen
  argument: Close, Add to Anki, View in Anki, Play audio, the entry and
  dictionary moves, Back, Forward, the two selection scans, Toggle word
  highlights, Mark word as known and Ignore word.

The worker toggles `hoverEnabled` inside its storage queue with the same
revisioned options write as the toolbar switch. A popup-action command goes to
the active tab as `hd_reader_command`. The manifest starts a reader in every
web page frame. Each frame scans and renders its own popup within that frame's
viewport; [asbplayer](asbplayer.md) uses this for video subtitles. When a page
wrapper enters fullscreen, its reader mounts the popup host inside that wrapper
so the browser's fullscreen layer can paint it; on exit the host returns to the
document body. Replaced elements and open shadow-root hosts use the body fallback,
where the fullscreen layer may obscure the popup. Every frame's reader runs the
matching keybind action, with a count of one for entry moves. Only a frame with
an open popup, or a selection for the scans, acts on it; Toggle word highlights
toggles every frame's own marks. Chrome alone can change
these shortcuts, as with Yomitan on Chrome. The Keybinds section lists
`chrome.commands.getAll()`, refreshes the list when its window regains focus,
and opens `chrome://extensions/shortcuts`.

![Browser shortcuts listed in Keybinds](assets/settings-browser-shortcuts.png)

![Keybinds in Settings with Yomitan's default bindings](assets/settings-keybinds.png)

## Search page

`search.html` is Yomitan's search page and popup window (#610): somewhere to
look up a word met outside a web page, such as on an Anki card. Type or paste it
into the box and press Enter or the Search button; Shift+Enter starts a new
line. It follows yomidevs/yomitan@d3c54c1 `ext/search.html` and
`ext/js/display/search-display-controller.js`.

**Opening it.** Yomitan's three browser shortcuts open it in a new tab
(suggested as Alt+Insert, as in Yomitan), in the current tab or in a popup
window. **Search**, beside **Settings** in the toolbar button's menu, opens it as
the first does. **Settings → Reading → Search page → Show Search in the toolbar
menu** (`showToolbarSearchButton`) hides that button; it is on by default
because the issue's owner asked for it there. As Yomitan's backend does
(`_onCommandOpenSearchPage`, `_onCommandOpenSearchPageCurrentTab` and
`_getOrCreateSearchPopup`), a search page that is already open comes to the
front instead of a second one opening: the new-tab and current-tab ways take
any open search page, the popup window only one in a popup window. The page
brought forward focuses its box and selects the box's text, so the next
keystroke replaces the last query (#768): `search-window.js` sends it the
page's tab id, which `search-shell.js` hands its frame as an Escape.
`search-window.js` holds this for the worker's shortcuts and the menu, and
finds the open pages with `runtime.getContexts` because tabs hide extension
URLs. The popup window is 600 × 640 by default, larger than Yomitan's
400 × 250, so that Design's default popup fits in it. **Settings → Reading →
Search page → Popup window width** and **Popup window height**
(`searchWindowWidthPx`, `searchWindowHeightPx`, #656) set its size, as
Yomitan's Popup window → Size does (`popupWindow.width` and `height`), from
200 to 16,384 pixels. Chrome fits a larger window to the screen. Firefox does
not: it opens a window asked to be larger than 16,384 pixels at 16,384, and one
asked to be 2^31 − 1 pixels wide at its 95-pixel minimum.

**Appearance.** The page follows the popup theme as Settings does:
`settings-theme.js` applies the saved theme before the first paint and
`applyPageTheme` follows later changes. Under a bundled renderer (Nazeka,
Plain, JL, Bee or Crystal) the page keeps Default's palette, as Settings does.

**Results.** The page loads the reader into itself with `reader-page.js`, as
the startup page does, and the reader docks its root popup over the page's
results area before its first lookup, with its host inside that area (the
page's Results landmark). A search shows the box's text above the results, as
Yomitan shows its query, and looks it up from its first character, as a hover
there would, after any brackets, punctuation, spaces or wave dash (〜 or ～) it
opens with: a pasted line such as 「食べたかった」 looks up 食べたかった, and
～ている looks up ている rather than the grammar dictionary's ～ている
pointer. Its other words can then be looked up like any page text. Mining
takes the sentence around the word from that text, cut at its terminators as
on a page, where Yomitan's search page takes the whole query. A word typed
alone is its own sentence, as in Yomitan, so a new note gets the word there,
while updating an existing note from it leaves the note's sentence and
screenshot fields as they are (#655; see [Anki submission](#anki-submission)). The docked popup is the reader's own, with its renderer,
tabs, Anki and pronunciation controls, Notes and child popups. It fills the
results area, follows its size and has no resize grip. A search ignores
**Japanese text only** and the lookup switch, since the reader asked for it;
looking up the page's text by hover still follows both. A search that finds
nothing says **No definition found.** in the results area, with the pencil
while the personal dictionary is on, and one that fails says **The lookup
failed.** with **Try again**.

**Clicking words.** **Settings → Reading → Search page → Look up words with a
click** (`searchClickLookup`, #656) is off by default, as Yomitan's **Search
terms when clicking text from the results list** (`scanning.enablePopupSearch`,
yomidevs/yomitan@ac1d839 `ext/data/schemas/options-schema.json`) is. While it
is on, a primary click on a word of the query above the results shows that
word's results in the results area, as a click in Yomitan's query parser does
(`ext/js/display/query-parser.js`, `searchOnClick`), and a click on a word in
the results opens it in a child popup, as **Child popups → Click a word** does
elsewhere; Yomitan replaces its results with the clicked word's instead, with
its history to go back. Without the option those words wait for the
activation key, as page text does, and with it the key still works. The click
looks the word up as the key would: from the clicked character, with
**Japanese text only**, also while lookups are off, as a search is. A press
that travels 3 pixels or more, or that leaves a selection, is a copy and looks
nothing up; links, buttons and disclosures in the results keep their own click;
a Note being written or saved keeps the result; and a click on the word
already shown looks nothing up again. A **Toggle option** keybind can switch it.

**Romaji.** **Settings → Reading → Search page → Convert romaji to kana**
(`searchRomajiConversion`, #769) is on by default, as Yomitan's
`general.enableWanakana` is. While the search page reads Japanese, Latin
letters typed or pasted into the box become hiragana as they go in, and
capitals katakana: `taberu` shows たべる, and Enter searches it. The
conversion is Yomitan's own (`ext/js/language/ja/japanese-wanakana.js` and the
files it imports, unchanged in `extension/vendor/yomitan/language/`), with
its table after Mozc's: doubled consonants make っ, and an `n` or `ny` just
before the caret waits for the next letter, so `nn` or `n'` make ん before a
vowel, and a search turns an `n` still waiting into ん. An input method's
composition is its own, and is not converted. Lines walked from the history,
the Clipboard monitor's text and a paste outside the box are searched as they
are. In another language the box keeps Latin letters as typed, and so does a
Japanese box with the option off.

**Dismissal.** The docked result is the page's content rather than a popup over
a word, so what would close a popup closes only the child popups opened from
it: a click outside, the pointer leaving, the hide delays, a changed selection
or a click into a frame. Escape first closes a Note form, a menu or a child
popup, as everywhere, and then goes on to the page, which focuses and selects
the box, as Yomitan's search-scope Focus search box hotkey does on Escape. As
on Yomitan's search page, a character typed while focus is outside a text field
or control goes into the box, Ctrl+U clears the box, and text pasted outside a
text field is searched. The popup's own controls and Note form keep their keys,
Ctrl+U included, and pastes: its shadow root is closed, so the page treats
focus anywhere in the reader's host as the popup's.

**Staying current.** A lookup sent for the docked result finishes even when
the pointer moves on. A dictionary change or a lookup option change looks the
docked result up again with the current options, as Yomitan's search page
searches again when its options change (`Display.searchLast`). It stays the
same request, so its lookup count does not go up; a Note being written, or
being saved, holds the refresh until it is done. The worker sends the search page's pronunciation
progress and takes its mining screenshots as it does the startup page's
(`readerPageSender`): an extension page's messages may come without its tab,
and tabs hide its URL.

**Clipboard monitor.** The **Clipboard monitor** switch at the top of the page
is Yomitan's search page clipboard monitor (#639; yomidevs/yomitan@ac1d839
`ext/js/comm/clipboard-monitor.js`, `clipboard-reader.js` and
`ext/js/display/search-display-controller.js`). It is off by default. While it
is on, `search-clipboard.js` reads the clipboard every 250 ms, and text copied
in any tab or program goes into the box and is searched as a paste is, once for
each new text, trimmed. A longer copy is searched from its first 1,000
characters, Yomitan's default maximum clipboard search length: echoing a
100,000-character query held the page for about 30 seconds in Chrome 152. The
offscreen document sends only those characters, counted from the end of the
copy's leading spaces: it and the worker carry every lookup, and sending a
1,000,000-character copy through them four times a second held lookups for up to
270 ms. A paste is still searched whole. What was on the clipboard when the
monitor started is not searched, nor is text without a Japanese character (the
reader's `isLookupWorthy`, the characters of its Japanese text only gate;
Yomitan's `isTextLookupWorthy` also counts CJK punctuation and fullwidth Latin
letters and digits). Text copied or cut on the page itself is not searched
either: the monitor starts over from it, as Yomitan's `_onCopy` ignores the
search page's own copies. A Note being written or saved in the result holds the
monitor off (`holdsNote`), so copying a meaning from another tab cannot discard
the draft; that text is not searched. The switch is the optional `clipboardRead`
permission itself: turning it on asks the browser for it, turning it off gives
it back (Chrome then grants it again without asking; Firefox asks each time),
and every open search page follows a change through `permissions.onAdded` and
`onRemoved`, so it needs no stored option. Only the search page reads the
clipboard: it sends `hd_clipboard_read` to the worker, which accepts it from
that page alone and relays it to the offscreen document, never to a linked
browser's host, and the offscreen document answers only the worker. The switch
and the monitor are `search.html`'s, over the header of its frame (see Custom
JavaScript below): Firefox asks for a permission only from the document whose
control the user clicked. As Yomitan's
`ClipboardReader` does, Chrome pastes into a text area there, which needs
neither focus nor a prompt once the permission is granted; the text comes from
the paste event, which is cancelled, because laying out 300,000 pasted
characters took 16 to 34 seconds where the event takes 5 ms. Firefox, whose
paste command sometimes fails, uses `navigator.clipboard.readText()` in the
background page's engine frame.

![The search page with its Clipboard monitor on, showing 読む, copied in another tab](assets/search-clipboard-monitor.png)

**Anki Template switch.** Where Yomitan's search page has its profile switch,
before the Clipboard monitor (yomidevs/yomitan@ac1d839 `ext/search.html`,
`#profile-select`, and `search-display-controller.js` `_updateProfileSelect`),
the page has an **Anki Template** menu (#656). It lists the Templates and
chooses the one the built-in Anki button uses, which is the first: choosing one
does what **Settings → Anki → Set built-in** does, moving it first and keeping
the others' order. What follows the first Template follows the choice too: the
duplicate index, and the Anki statuses that word highlighting and definition
blur read; the Relay API lists its card formats in the new order; custom Anki
buttons keep their own Templates. As Yomitan's profile switch, it shows only
with more than one Template, has no visible label, and names itself in its
accessible name and in the heading of its list. The list is sorted by name
rather than in Settings' order, so it stays put as a choice moves its Template
first and the arrow keys can walk it. The switch is `search.html`'s, as the
Clipboard monitor's is: the frame may write only the reader's own option. It
writes the choice with the stored record's revision and writes it again after a
conflict, and while one choice is saved, it saves only the last one made
meanwhile. A choice made with the mouse or a tap hands focus back to the frame,
as a click on the Clipboard monitor switch does; the arrow keys change the
choice and keep focus. Yomitan's profile switch chooses a whole profile;
Hachidori has no profiles until the multi-language work adds them (#640), which
leaves profile switching to it.

**User scripts.** The JavaScript of **Advanced → User scripts** runs on the
search page as it does on web pages (#644). Chrome and Firefox run no user script in an
extension page: `userScripts.register` refuses a `chrome-extension:` match
pattern, `userScripts.execute` and `scripting.executeScript` cannot access the
page, and an extension page's policy forbids running a string as code. So
`search.html` holds the page itself, `search-frame.html`, in a sandboxed frame
(`manifest.json` → `sandbox`), whose policy allows `eval` and still refuses
inline script. Once the reader is ready, the frame runs each source the worker
registered for web pages (`custom-javascript.js`), in order and each in its own
`try`, so the scripts run only where they run on web pages: once Chrome's **Allow User Scripts** or Firefox's
`userScripts` permission is on. It shares the frame's document with the
reader and reaches the docked result through `host.shadowRoot`, as on a web
page; unlike a user script in its own world, it also shares the reader's
JavaScript globals. There is no `custom-javascript-bridge.js` in the frame:
nothing but the extension reaches its pages, so while a switched-on user
script has JavaScript the reader in `search-frame.html` attaches an open root
itself.

A sandboxed frame has no extension APIs, so `search-shell.js` in `search.html`
answers for it over one `MessagePort`: `search-bridge.js` makes the channel and
offers its port to the extension's origin, which the frame's location keeps, so
only `search.html` can take it. Whatever the frame is served, the script can
use too, where on a web page it has no extension messaging at all, so the frame
gets what the reader needs and no more: the requests a content script's reader
sends, and of option writes only the reader's own, one **Toggle option**
keybind's boolean; the stored keys the reader reads, with the AnkiConnect key,
which the reader never uses, left out of the options; and the events sent to
the reader. The frame's debug log goes to the extension's store, measured and
redacted again by `search.html`, and may update only the records the frame
wrote. The Clipboard monitor's switch and its reads stay in `search.html`,
which lays the switch, and the Anki Template switch beside it, over the end of
the frame's header, where the frame keeps both controls' room invisibly, and
shows them with the frame's themed page. Only text with a Japanese character,
the reader's own `isLookupWorthy` test, goes on to the frame, which searches it
and tells `search.html` when its reader is ready and when text is copied there.
The monitor hands the user's script no other text. In Chrome, while Hachidori
holds `clipboardRead`, a user script can still read the clipboard itself, on
the search page as on any web page; in Firefox it cannot. A mouse click or a
tap on the switch, if the switch does not have focus, hands focus back to the
frame once the click is done (a tap focuses the switch after its `pointerup`),
where the reader's keybinds and activation key work. A focused switch keeps
focus: after Space, and after a screen reader's or voice control's click,
which Chrome sends as pointer events once it has focused the switch. There
Escape and Ctrl+U still reach the box, and the reader's keybinds wait for
focus to return to the page.
Firefox has sandboxed pages from 154; in Firefox 153 the frame is an ordinary
extension page, with its own API, where the script does not run and the
channel carries only the debug log and the Clipboard monitor.

**History.** While Settings → Advanced → Search history is on (it is off until
switched on), the page keeps each line it searches, typed, pasted or read by
the Clipboard monitor, in the IndexedDB database `hachidori-search-history`,
which `search.html` serves to its frame and Settings counts, limits and clears
(`search-history.js`), and its keys act. Up and Down in the box walk the lines
as a shell's do. The searched text takes focus after a search; there the arrow
keys move Rubi's cursor by word and row (`search-lines.js`, a port of Rubi's
`core/text_rows.c`), each word looked up, and past the top row on to earlier
lines between their neighbours' dimmed rows, and Enter adds the word to Anki.
User scripts reach the lines through `HDSearchHistory`. The lines are in no
backup. [Search history](search-history.md) has the details.

Not ported: Yomitan's background clipboard monitor, which opens the search
page when text is copied; its clipboard search mode (Update query only) and
the setting for the maximum clipboard search length; profiles, and so the
profile switch (#640); the query parser's word
segmentation and readings; going back and forward between searches in the
browser's history; the popup window's position and state settings;
Shift-, Ctrl- and middle-clicks on the menu's Search; and focusing the results
after a search, which lets PageDown scroll them. Here focus goes to the
searched text, whose arrow keys move its cursor, so a typed character still
goes into the box; Alt+ArrowUp and Alt+ArrowDown move between the result's
entries and Tab reaches its controls. Tab past the last of them, or from the
searched text when the result has none, comes back to the box and selects its
text instead of leaving the page (#768): the frame's last Tab stop hands focus
straight on. Shift+Tab keeps its order.

![The search page with a real result, the toolbar menu and the popup window](assets/search-page.png)

## Page scanning and exact selections

Dictionary keys longer than the configured scan length can still be found.
Hoshidicts' importer lists every key longer than 16 code points by its first
eight code points in a per-dictionary `scan.idx`, and `Lookup::lookup` extends
past `scanLength` only when the processed text begins like one of those keys, up
to that key's length plus eight code points for an inflected ending; other text
keeps the cost of `scanLength`. `packageFromIndex` records the longest such key
on the package row as `longKeyLength` (0 for packages imported before the index
existed). The reader collects `max(scanLength, longKeyLength + 8)` code points
of page text across enabled term packages, capped at 256, while still
requesting `scanLength`.
Scans shorter than eight code points never extend, so a clicked-kanji lookup
stays one character.

Google Docs paints its pages to `<canvas>`, so no caret API finds text there.
While Settings → Reading → Scanning → **Look up words in Google Docs**
(`options.googleDocs`, on by default) is on, the service worker registers
`google-docs-flag.js` through `chrome.scripting` as a `document_start`,
main-world content script on `*://docs.google.com/*` (and unregisters it when
the switch goes off). The script
sets `window._docs_annotate_canvas_by_ext` to the allow-listed ID Yomitan uses,
which makes Docs also draw an SVG annotation layer: one
`.kix-canvas-tile-content svg>g>rect` per run of text, carrying the run in
`aria-label` with its `x`, `y`, `transform` and `data-font-css`. On
`docs.google.com` the reader then tries that layer before the caret path: it
enables a probe stylesheet that makes only those rects hit-testable for the
duration of one `elementFromPoint`, lays an invisible SVG `<text>` imposter
with the run's position, transform and font over the hovered rect, bisects the
glyph offset from the imposter's client rects, and hands the imposter's text
node to the ordinary scan and sentence pipeline with the imposter as the sole
source. One imposter is kept per hovered rect so repeated moves share the
pending lookup and the popup stays anchored; hovering another rect replaces it,
and turning the switch off or tearing the reader down removes it and the probe
stylesheet. The sentence is therefore the hovered run, the highlight is drawn
on the invisible imposter, and Google may change the mechanism without notice.
With the switch off, or on any other host, nothing is injected and scanning is
unchanged.

Pointer scanning first requires the caret's complete Unicode character rectangle
to contain the pointer, with two CSS pixels of tolerance. The hit-tested page
element must contain that text node, so padded tiles and unrelated elements
covering text cannot trigger distant lookups. This applies equally to horizontal
and vertical text; exact selections and the reader's boxed-glyph drag keep their
own selection rules.

Where a line holds both directions, Chrome's caret hit test answers the outer
half of the glyph at either end of a run with the run's other end: on a
right-to-left page, the left half of the first glyph of a run of Japanese gives
the caret after the run's last glyph. When the caret's glyph misses the pointer
and the hit-tested element's block is right-to-left, the reader bisects that
element's own text nodes for the glyph under the pointer, as the paths below
do, under the same two-pixel rule. Left-to-right blocks skip the search, so a
right-to-left run in one, such as an Arabic word in English, still misses at
its ends.

Netflix lays its player's controls over the subtitles, where the hit test finds
the controls instead of the line. On `www.netflix.com`, where the hit test finds
no glyph under the pointer, as over a transparent control or a panel's
background, the reader looks for one in the lines' own text (each
`.player-timedtext .player-timedtext-text-container`), bisecting each text
node's client rects as the Google Docs path does, and scans from that glyph. As
anywhere, the glyph must contain the pointer within two CSS pixels. The
player's own text, a menu over a line included, is hit-tested first as on any
other page. A line is found the same way when Netflix's subtitle layer takes no
pointer events. With YouTube mining on, the reader does the same on
`www.youtube.com` for YouTube's captions (each `#movie_player
.ytp-caption-window-container .caption-window`): when the controls auto-hide, a
caption drops into the box of the invisible control bar, which still takes the
hit test, and the miniplayer's scrim covers its caption while the pointer is
over it. The bar's own text, its time display and chapter title, takes the hit
test over a caption too, while the bar is hidden and still as a move onto the
caption brings it back, so a caption glyph under the pointer outranks text in
the bar (`#movie_player .ytp-chrome-bottom`), which is looked up only where no
caption glyph is; YouTube shows no caption over the bar otherwise. A caption
window whose text has no client rect near the pointer is not walked: its own
box can be smaller than its text. With the switch off, YouTube is scanned as
any page.

An `<input>` of type `text` or `search` (Chrome reports a missing or unknown
type as `text`) or a `<textarea>` keeps its value in user-agent shadow DOM that
no caret API enters. When the hit-tested element is such a field with a value,
the reader scans an imposter, as Yomitan's `TextSourceGenerator` does: a `<div>`
with the value and every computed property of the field, laid over it with its
scroll offsets inside an invisible, unselectable, `aria-hidden` container
appended to `<body>`. An input's copy is one unwrapped line, centred in the
content box as the input centres its text, and narrowed by a search field's
clear button or a datalist's picker. The glyph is bisected from the copy's
client rects and must pass the two-pixel rule above and lie where the field
shows text, so padding and text scrolled out of sight look up nothing. As for
Google Docs, the copy is the scan root and its text node the only source: the
match never runs past the value, a textarea's sentence ends at its line breaks,
and the highlight falls on the invisible copy. One imposter exists at a time
and is kept while its field keeps its value, scroll offsets and place, so moves
over it share the pending lookup and the popup; it is removed once it neither
anchors the root lookup nor lies under the pointer, and when the root popup
closes. Page scans never enter it.

Password and other input types, hidden fields and fields masked with
`-webkit-text-security` are never read. Editing is untouched: the field keeps
its focus, caret, selection, value and scroll, a click into it still dismisses
the popup, and a selection inside it still starts no lookup. An activation key
pressed while the pointer rests on the focused field it has clicked or typed in
since it last moved scans nothing, so Shift for a capital letter does not cover
the field; moving with the key held looks up as usual. A scan-button press on a
word in a field looks it up without pasting or navigating; elsewhere in a field
the press keeps its native action.

Automatic scanning reads page text in DOM order regardless of layout, as
Yomitan's default layout-unaware scan does: it crosses inline and block elements
alike, including glyphs boxed one per absolutely positioned span by an overlay,
and stops only at `<br>`, editing controls or contenteditable text; a text
field's own value is read only through its imposter. The
candidate's sources are the run of neighbouring text nodes around the hovered
glyph, up to 200 characters each way, cut at a whitespace-only text node
containing a line break (the separator between blocks in page source and in
overlays) and at the edge of the paragraph, list item or table cell the glyph
is laid out in; flex, grid and positioned boxes, which overlays use for every
glyph, are crossed. The highlight is drawn in that source text. The Anki
sentence, the Note prefill and a custom link's `%s` are Yomitan's sentence cut
out of it by `sentence.js`: outward from the matched word to a terminator
(`。．.！!？?…` and their vertical forms, kept at the end) or a rendered line
break, leaving out a quote or bracket pair that encloses the word and keeping a
pair inside the sentence whole, capped at the 200-character extent and trimmed.
The sentence is cut around the hovered glyph first and again around the whole
matched word once the engine has answered. A focused page editor keeps printable
activation keys available for typing. Pointer lookups and modifier activation
still work over separate page text, including example links beside an
autofocused search field, and over that field's own words. The live
`onlyScanJapaneseText` option defaults to true; disabling it permits other
scripts in automatic scans.
Repeated pointer events for one pending candidate share its lookup, while a
changed anchor/query or failed request can start fresh work.
Retained selections are rechecked through the existing pointer throttle rather
than rebuilding their visible string on every mousemove; selection-change and
mouseup lookups still dispatch immediately.
Focus checks follow nested open page shadow roots, and editor focus cancels both
delayed and already-dispatched candidate work. Closed page shadow roots expose
only their host through browser focus/event APIs; their private editors cannot
be inspected. The reader does not intercept shadow creation or block every
focused component to guess at those internals.

While the personal dictionary is on (below), an automatic page selection takes
priority over pointer scanning and follows
the same lookup mode, activation key and `onlyScanJapaneseText` gate as a
pointer lookup, so with that default a selected English word or URL neither
looks up nor opens the popup. Hover mode accepts an ordinary selection. Activation and sticky
activation accept it only while the configured activation key is held. Plain
selection or other modifiers alone do not look up, paint a source highlight or
expose the personal-definition pencil. As with pointer lookup, another modifier
held alongside the configured one does not disable it. Lookup waits until the
mouse drag ends. Once an activation-qualified selection is accepted, key release
does not discard it, so the popup and pencil workflow remain usable. Explicit
selected-text commands from keybinds and startup practice bypass this automatic
activation gate, while reader disablement, the Japanese-only gate and editing
exclusions still apply.

The lookup sends the complete visible selected string without trimming or
truncation and accepts only results whose `matched` text equals that string.
Selection length overrides the configured scan length within the existing
engine scan window; a prefix-only result is not an exact match. A miss retains
selection ownership until the selection changes or is dismissed, so pointer
movement cannot silently replace it with a prefix. Its notice exposes the same
personal-dictionary pencil as term and kanji results, prefilled with the
selected word even when no dictionaries are installed. Dictionaries → Personal
dictionary → **Show a popup when a selection has no definition**
(`showNoResultNotice`, default on) owns that notice: switched off, a miss with
loaded dictionaries hides the popup and still retains the selection, while the
no-dictionaries notice stays because it reports that nothing is installed.
Saving uses the managed
Note append transaction and replays that exact request to show the new
definition; publisher dictionaries remain unchanged.

Automatic selection lookups are the personal dictionary's entry point, so
Dictionaries → Personal dictionary → **Use the personal dictionary**
(`personalDictionaryEnabled`, default on) owns them. Switched off, the reader
behaves like Yomitan: a selection change or drag release never looks anything
up, in any lookup mode, and a live selection no longer outranks the pointer, so
hover and activation-key lookups over highlighted text use the configured scan
length. A changed selection only releases a popup that Scan selected text or
Scan text at selection opened; those keybinds still look up the selection, and
their miss hides the popup like any other. The pencil is hidden with a host
attribute, as the audio button is, so a live toggle keeps an open Note draft;
the selection notice never appears and the no-dictionaries notice drops its
pencil sentence. Every term lookup carries `options.personalDictionary`, and
with `false` the engine service removes Hachidori Custom Dictionary glossaries
from `hd_lookup` and `hd_lookup_dictionary` replies, dropping a result that had
no others. It filters after the engine's `maxResults` cut, so a personal-only
term can use up one result slot. [Word highlighting](#word-highlighting)'s
`hd_segment` carries the same option; with `false` the engine service names
the custom dictionary as `hdw_segment`'s `excludedDictionary`, whose split
skips a result every glossary of which comes from it, so a word only the
personal dictionary has is no span and is left unmarked, as a hover would show
nothing there. The option is a reader preference: it never
disables, reorders, recompiles or removes the managed package, and turning it
back on shows the entries again without an engine reload.

The visible query and raw DOM highlight span are stored separately: hidden text
and block separators can make `Selection.toString()` differ from `Range.toString()`.
Reverse/cross-inline ranges retain their exact source offsets. The selection's
sentence is read as a hover over its first selected character reads one, from
the scanned text nodes around it, so the furigana, scripts and hidden text of
the element containing the selection stay out of it, and a selection that
leaves that character's block is cut at the block's edge. Selecting a
glossary inside our closed shadow root preserves the current view. Pending
selection replies share pointer cancellation and are rejected after dismissal
or relevant storage invalidation; that invalidation also releases completed hits
and misses for a fresh attempt with the new dictionaries or result options.
Initial selection replies also revalidate the selected text, so an in-flight
page edit cannot display an obsolete result. Escape dismisses retained misses
even when it is also the activation key. Note refresh and kanji Back replay the
stored exact descriptor even if editing has collapsed the page selection,
while an internal link uses its own query, reading and prefix-matching mode.
Visibility checks distinguish hidden subtrees (`display:none`) from inherited
`visibility:hidden`, whose children can restore visible text or editing surfaces.

## Frequency ranking controls

Bee's Ultimate Kanji Dictionary publishes its rich character cards and character
ranks in term banks. Ordinary `hd_lookup` replies exclude that dictionary's
character-frequency group (#724), so word frequency tags, averages and mined
frequency fields use word ranks. The explicit `hd_lookup_dictionary` route used
for clicked-kanji cards retains the group. The correction uses the canonical
dictionary title, so display aliases do not change it, and applies immediately
to installed archives without reimporting them. Native `kanji_meta_bank` ranks
already stay in native kanji lookups in the engine.

The generated Yomitan index's optional `frequencyMode` survives package metadata,
Settings presentation writes, reimports and reload reconciliation. Existing
packages recover it from their committed generation's index without a new schema
or WebAssembly build.

A list can declare `occurrence-based` and still hold ranks: some lists from
yomitanfrequencies.org do (#684). After the native import, `frequency-mode.js`
reads such an archive's freq rows. In an occurrence count, words seen once are a
large share of the list (Zipf's law); in a rank list only the top word, with its
few readings, has 1. So when the smallest value is 1 and at most 1% of the rows
have it, the generation's `index.json` is rewritten as `rank-based`, and its
averages and Auto direction treat it as a rank list. Only declared occurrence
lists are read; an installed package keeps its mode until it is reimported or
updated.

Selecting one enabled frequency dictionary saves its title and inferred direction
in one existing options patch: `rank-based` selects ascending and
`occurrence-based` descending. For a dictionary that declares neither,
`frequency-direction.js` compares common and less-common Japanese words through
the engine, as Yomitan's `SortFrequencyDictionaryController` does; an
inconclusive sample reads it as ranks and selects ascending. Wherever
Hachidori has to give a missing `frequencyMode` one meaning (that fallback,
blur's Automatic order and the popup's averages), it reads a rank list, as
Yomitan's rank aggregates count it (`anki-note-data-creator.js:184` at
yomidevs/yomitan@d3c54c1): CC100, BCCWJ and most other Japanese lists are ranks
that predate the field. The Yomitan API reports the mode as `null`, and the Anki
aggregate markers keep Yomitan's filter, which counts such a list for the rank
and the occurrence markers alike. The original Innocent Corpus is the common
exception: it counts occurrences without declaring it, so, as in Yomitan, its
values average with the ranks, and its blur needs Descending chosen by hand. The
direction sample still sorts it descending. The explicit **Auto direction** button
reapplies that mapping. Manual directions remain unchanged during rendering,
metadata updates and restart. These are numeric directions, not universally
"common first" or "rare first" labels.

**None** (no sort dictionary, an empty `frequencyDictionary`) leaves frequency
out of lookup ranking: results keep the dictionary order, as Yomitan's do without
a sort frequency dictionary (`translator.js:123-128` and `:2205-2211` at
yomidevs/yomitan@d3c54c1, hoshidicts#43 for #575). The order control's
**Automatic** does the same, and **Disabled** bypasses frequency ranking.
Selecting Automatic or Disabled in the order control remembers
the inactive selected dictionary; choosing None explicitly clears that selection.
Only an explicit dictionary selection or Auto action derives a numeric direction.

An unavailable choice remains visible until authoritative options change, with
manual directions and Auto unavailable. The background still prunes removed or
disabled dictionary references in its state commit; Settings does not race that
commit with a local rewrite. A focused chooser retains its native draft and CAS
base across incoming events, but refuses a choice that lost frequency capability
before the change event completes.

![Frequency direction controls in Settings](assets/frequency-direction-settings.png)

## Words that only frequency or pitch dictionaries have

Settings → Reading → Results → **Show words that only frequency or pitch
dictionaries have** (`showMetadataOnlyResults`, off by default, #620) adds
`metadataOnlyTerms: true` to every hover, selection, dictionary-link and
search-page lookup.
hoshidicts' `LookupOptions::metadata_only_terms` then turns the frequency and
pitch rows keyed by the scanned text into a result without glossaries, one per
reading the rows name, unless a result with definitions is that word with that
reading and so shows those rows already. Yomitan has no such option: its
results come from term banks alone, and it attaches frequencies and pitches to
them afterwards, a row that names a reading only to a headword with that
reading (`_getDeinflections` and `_addTermMeta` in
`ext/js/language/translator.js` at yomidevs/yomitan@d3c54c1).

- A row has no part of speech, so, like a term-bank entry without one, it
  answers only deinflections that need none. Those are the text as written,
  after preprocessing, and the few dialect rules that carry no part of speech,
  such as kansai-ben -うたら for -ったら. A row for ググる is not found for
  ググった.
- Such a result comes after the results with definitions that match as much of
  the text and before those that match less, so it comes first only where it
  matches more of the text than all of them, or where a dictionary link asks
  for its reading (`primaryReading`). A reading that no dictionary gives
  a defined word is such a result too (#658): JMnedict lists 田中 without a
  reading, so a hover on 田中 shows JMnedict's entries for 田中 and then 田中
  read だなか and たなか with Jiten's frequencies. The results with definitions
  keep their order, so `maxResults` can only cut the last of them.
- `hd_lookup_dictionary` (clicked-kanji term routes) never returns these
  results. Word highlighting's `hd_segment`, the Anki sentence-furigana split,
  the relay API and the startup practice probe do not ask for them, because a
  frequency list's kana fragments would otherwise win splits (はまだ over は
  and まだ).
- The popup shows the headword, reading, frequency tags and pitch accents with no
  definition card. A dictionary tab shows only results with that dictionary's
  cards, so these results appear under All. Nazeka draws them too.
- JL and Bee's Theme lay results out dictionary by dictionary, Plain shows only
  definitions, and Crystal hides a result that has no dictionary section, so
  these words would leave them an empty popup. With them a lookup does not send
  `metadataOnlyTerms` (`DEFINITION_ONLY_RENDERERS` in `content.js`'s
  `termPayload`) and behaves as with the option off, notice and pencil
  included. A popup, or the search page, that shows results when the theme
  changes keeps them until the next lookup.
- Definition blur decides on the first result. A request whose first result has
  no definitions is never blurred, so its autoplay is not held.
- Lookup statistics and the Anki maturity check also take the first result, so
  with the option on a word without definitions is counted when it comes
  first, fragments such as はまだ included.

The option stays off by default. In the five recommended dictionaries as of
2026-10-31, 18,235 of Jiten's 454,276 expressions are in no term dictionary.
Hovering each of the first 40,000 characters of 吾輩は猫である gives a
frequency-only first result 1,387 times (3.47%), and most of those are kana
fragments such as はまだ and こで. #626 tracks the default. Over the same
hovers, the readings of #658 change no first result and add 16,656 entries
after the defined words to 12,436 hovers (31%): 8,416 other readings of a
defined word, often a name reading of a single kanji (出 read いざき), 5,383
kana rows without a reading (てい) and 2,855 katakana readings (人 read ヒト).

## Popup metadata controls

Design has independent controls for frequency source names, number
abbreviation and averages, the headword's pitch and its preferred dictionary, pitch
badges and their dictionary names, and grammar tags. Frequency metadata defaults
to Yomitan's values without dictionary names: each dictionary's own display
value, such as `51,499` or `142位`, otherwise the plain number, and averages as
plain numbers. **Abbreviate large numbers** opts into compact values such as
`51.5k`. The first
result's frequency tags are the same Yomitan-like two-tone tags as every later
entry's metadata row; a filled source segment appears only when names or
averages are shown. Kana-derived values retain the visible Yomitan/Jiten `㋕`
marker, while source and numeric detail remain available on hover and to screen
readers. The tags sit inside the primary result, before its pronunciation
metadata and definition cards, instead of occupying the popup-wide headword
header or claiming a separate chrome row. The lower chrome row is reserved for
dictionary tabs and is omitted when no tabs exist. Grammar tags default to
hidden; opting in places them in the same result metadata group. Explicit saved
display choices are preserved.
The headword's pitch, pitch badges and pitch dictionary names remain on, and averages remain
off. IPA transcriptions and definition tags remain visible independently. Pitch
badges are Yomitan's pronunciation markup (#364): one `li.pronunciation-group` per
pitch dictionary starts with its `pronunciation-dictionary` tag, followed by each
of that dictionary's accents as an `li.pronunciation` drawn by a port of
Yomitan's `PronunciationGenerator`: the overlined text with its downstep hook and
nasal and devoice marks, the `[n]` notation and the SVG graph. Design's **Show
pitch accent text**, **position** and **graph** switch those notations with
Yomitan's defaults (text and position on, graph off); a hidden notation is not
built. A string pattern such as `"LHL"`, which hoshidicts delivers beside a
placeholder position of 0, is read with Yomitan's `isMoraPitchHigh` and
`getDownstepPositions`, so it shows `[2]` like the integer form, in the badges,
the headword's pitch and the Anki pitch markers alike. A pattern may also mark
accent phrases (#810): `.` between phrases and a final `-` on a phrase that does
not drop after its last mora, so 月雪花 is `LH.LH.LH`, いの一番 `HL.LHLL` and
千載一遇 `LHHH-.LHHH-`. Each phrase is numbered within itself, as Daijirin and
Shinmeikai do (`[2]-[2]-[2]`, `[1]-[2]`, `[0]-[0]`); a phrase boundary draws
no downstep hook unless its phrase drops, the graph starts a new line at each
phrase, and the first mora of each later phrase carries
`data-accent-phrase-start`. The pitch text writes `・` before that mora, as
NHK does (はん・えいきゅうてき, #840), in a
`span.pronunciation-accent-phrase-separator` that is not a mora, and so does
the headword's pitch (#829); labels and Anki fields keep the plain reading. A pattern with neither mark reads as before, and a
pattern of more than one phrase has no group. A string position may also end
in the word's actual pronunciation (#810): kana after a space, following
either a pattern or a downstep number, so 症候群 しょうこうぐん is
`{"reading": "しょうこうぐん", "pitches": [{"position": "LHHLLL ショーコーグン"}]}`
or `"3 ショーコーグン"`, and 千載一遇 `"LHHH-.LHHH- センザイイチグー"`. The
pitch list, the headword's pitch (#829) and the Anki
`{pitch-accent-graphs-jj}` labels write those kana in place of the reading, and
the position, `nasal` and `devoice` count their morae. The reading still keys
the entry: lookups, the headword's furigana and every label use it. The kana ride in `position` because
hoshidicts reads only the `position`, `nasal` and `devoice` of a pitch and
hands a string position over whole; a position without them reads as before.
Yomitan accepts only `H` and `L` in a string position, so a dictionary that
uses either #810 form is for Hachidori. A dictionary marks a
long vowel that is optional (#828) by writing it `(ー)` in those kana, so 先生
せんせい is `"3 センセ(ー)"`: usually said センセー, but センセイ as well. The pitch
text and the headword's pitch write ー with a small △ under it, as 日本国語大辞典 marks センセイ, on a mora
with `data-optional-long`, and the Anki labels write a plain ー. Only the
dictionary knows which words lengthen (not 姪 めい or 毛糸 けいと), so no setting
derives it from the reading. `reading [n]` stays in
every accent's tooltip and accessibility label. Design's **Hide repeated
pitch accents** (`deduplicatePitchAccents`, on by default) shows an accent once,
under the first pitch dictionary in order that gives it: accents are equal when
their kana and downstep are, so NHK's `0` and another dictionary's `LHH` for
the same reading are one. Accents of one dictionary that differ in their nasal,
devoiced or optionally long morae are all shown (#841). A dictionary left with no accent of its
own has no pronunciation group. Off, only a dictionary's repeat of its own accent is
dropped. It changes the popup's pitch list alone, not the headword's pitch or
Anki fields. **Show pitch on the reading**
draws the headword's pitch on its reading, not in its furigana (#606), which
stays what it is with the pitch off: the reading follows the headword where
Yomitan's *Term furigana and reading* display puts it (`.headword-reading-outer`
in `ext/css/display.css` at yomidevs/yomitan@d3c54c1), at three quarters of the
headword's size, a quarter of the headword's size after it (Yomitan's 0.5em of
its 14 px text beside a 2em headword), in the furigana's colour. 好き嫌い reads
好(す)き嫌(きら)い, then すき＼きらい. A headword without kanji spelt in its
reading's kana (てくてく, or テレビ read てれび) has no furigana and carries the
pitch on its own kana, as JL marks one. The headword's pitch is the first that
the preferred pitch dictionary, else the first one in order, gives, written as
that dictionary writes it (#829): 先生 reads せんせい in its furigana, then
センセー from `"3 センセー"`, and 半永久的 はん・えいきゅうてき from
`HL.LHHHHH-`. A kana headword keeps its spelling, so where the dictionary's
kana differ by more than script, or have a `・`, the reading follows it
(ありがとう, then アリガトー). A headword in kanji whose reading is
itself has no reading to show, as in Yomitan (`data-reading-is-same`), and no
kana to carry a pitch unless the dictionary gives its own. JL, Bee's Theme and
Crystal draw their own marker on the reading. **Reading pitch style** picks the notation. Contour, the
default, draws a line over high morae, under low ones and a stroke at each rise
and drop in the pitch colour. Overline builds the morae with the badges'
`createPronunciationText`, so the headword's pitch shows the badges' line over
high morae and downstep hook in the text colour, with the same levels; nasal and
devoice marks, `[n]` and the graph stay in the badges. The style is disabled
while the reading's pitch is off. The reading is not selectable, like the
furigana, so selecting or copying a headword gives the word, and a double-click
on a kana headword selects it whole, as with the pitch off. Definition blur
blurs the reading with the furigana, and a kana headword's pitch lines wait for
the reveal. Under forced
colours the contour keeps its lines on their own sides, in the system text
colour, rather than boxing each mora in. Turning dictionary names off
removes the tags. IPA shows transcriptions without source-name labels. Tooltips and
accessibility labels retain source attribution, and visible pitch names and
labels follow dictionary aliases in place. Unfilled tags, pitch names, pitch
notation and lightly tinted frequency values use the theme's normal foreground,
including light themes.
When IPA sources exceed the existing metadata display budget, a collapsed
disclosure builds their tags on first expansion. Every ordered transcription
remains available; this is lazy presentation, not a source or data limit.
Frequency tags never count against that budget for themselves (#505): every
frequency dictionary a result carries keeps its tag in the first and every
later entry, however many are installed and wherever they sit in the
dictionary order. Their wrapped rows grow with the collection. Pitch badges
take no budget either (#607): every entry, first or later, shows every accent
of every pitch dictionary the engine returned for it, as Yomitan's
`createTermEntry` appends every pronunciation group
(`ext/js/display/display-generator.js:82-137` at yomidevs/yomitan@d3c54c1). So
非常, a later entry of a 非常に lookup, shows the pitch dictionaries it shows
when looked up on its own, however many frequency tags precede them.

Averages are Yomitan's: the floored harmonic mean of each dictionary's first
value (`getFrequencyNumbers` and `getFrequencyHarmonic`,
`ext/js/data/anki-note-data-creator.js:178-225` at yomidevs/yomitan@d3c54c1,
which its popup's Average tag shows, `dictionary-data-util.js:107-125`). A
value's number is the leading digits of its display value, else the value
itself, when positive, so `312, 19896㋕` is 312; as in Yomitan, a display value
written with thousands separators reads only its digits before the first
comma. Only a dictionary's first value counts: one whose first value has no
positive number adds nothing. `HDGlossary.frequencyMean` holds the rule, and the
Anki `{frequency-harmonic-*}` and `{frequency-average-*}` markers use it too.
`Avg rank` takes the dictionaries Yomitan's rank filter takes
(`HDGlossary.frequencyModeMatches`: all but those declaring `occurrence-based`;
a mode that is neither of Yomitan's two, which its index schema refuses, counts
as none), so a card's FreqSort field is the popup's `Avg rank`. Declared occurrence counts
aggregate separately from ranks, since a harmonic mean of ranks and counts is
neither; Yomitan's popup Average mixes them. `Avg count` takes only declared
occurrence lists, while the `{frequency-*-occurrence}` markers keep Yomitan's
filter and so also count lists without a mode. A dictionary without a
`frequencyMode` averages with the ranks, as Yomitan's rank average counts it,
so Jiten (`rank-based`) and CC100 (no mode) give one `Avg rank`. An undeclared
list of counts, such as the original Innocent Corpus, averages with the ranks
too, as Yomitan's popup Average averages it. Tags list
a dictionary's values in its own order, as Yomitan does, without moving `㋕`
values forward, so the first value shown is the one averaged. Type labels
remain visible as concise `Avg rank` or `Avg count` text even
with source names hidden, and each aggregate carries `data-frequency-average`
(`rank-based` or `occurrence-based`). As in Yomitan, every tag
that averages-off shows stays in the DOM after the aggregates, unchanged apart
from the `hidden` attribute, unless **Show each dictionary's frequencies with
the averages** (`showFrequencyTagsWithAverage`, off by default, so averages
alone are Yomitan's) keeps them shown there. Hidden tags take no layout,
stay out of the accessibility tree and still follow alias renames.
Custom CSS can reveal them with
`.gsm-hoshidicts-tag-frequency[hidden] { display: inline-flex; }`; a result with
no value to average also hides its frequency group or row, which such a
stylesheet must reveal too. Theme rules that want only the visible values can
add `:not([hidden])`. These display controls do not change native frequency
sorting or lookup results.

The preferred pitch source is a soft canonical-title preference: unavailable or
disabled sources fall back to another usable pitch source. A committed rename
follows the stable package ID, and actual removal clears the selection in the
same background options/state write. Turning the reading's pitch off remembers the source.

**Show pitch accent colours** (#458, off by default as in jp-mining-note)
colours by accent group: 平板 heiban blue, 頭高 atamadaka red, 中高 nakadaka
orange, 尾高 odaka green and 起伏 kifuku purple. `HDGlossary.pitchAccentCategory`
ports Yomitan's `getPitchCategory` with `isNonNounVerbOrAdjective`, and
`{pitch-accent-categories}` uses the same helper, so the popup and the card
agree: a downstep on a `v1`, `v5`, `vk`, `vs`, `vz` or `adj-i` term that is not
also `vs` and `n` is kifuku, and a pattern counts its first downstep. Unlike
Yomitan, a class counts only when the term's expression ends as that class's
dictionary form does: a verb class in an u-row kana and `adj-i` in い, each in
hiragana or katakana, and `vs` or `vz` in する, 為る, ずる or a kanji followed by
す or ず. Some dictionaries give nouns and na-adjectives one of these classes
(講談社 日本語大辞典 tags 自由 `adj-i`, 精選版 日本国語大辞典 tags suru nouns
such as 料理 `vs`), and those keep the group their downstep gives (#608).
Classical i-adjectives ending in し (遅し) do not count, because 講談社 also tags
nouns such as 遠回し `adj-i`. A pattern that rises again after its first
downstep is not one accent phrase and has no group (#596). Usually it is
several: 二十四時間 に＼じゅう・よじ＼かん is HLLLHLL, an atamadaka phrase and a
nakadaka one, but so is 十人十色 じゅ＼うにん・と＼いろ, whose phrases are both
atamadaka, so the pattern tells neither where a phrase starts nor what it is.
Yomitan's H/L strings also allow non-standard pitches, which no group
describes either. Such a pattern's badge, and a headword whose reading shows
it, keep the colours they have with the switch off, and
`{pitch-accent-categories}` leaves it out; Yomitan gives it its first
downstep's group. A pattern whose next phrase starts high after a high mora
(十字を切る [0・1], LHHHHL) looks like one phrase and keeps its downstep's
group. A downstep number is one phrase's accent, and Yomitan's schema reads a
list of them as different accents, so each keeps its group, even where a
dictionary lists a word's phrases that way (Kanjium's 二十四時間 [1, 2]).
A pattern in accent-phrase notation does say where each phrase starts, so each
phrase has its own group (#830): 二十四時間 `HLL.LHLL` is atamadaka にじゅう and
nakadaka よじかん. The word class is
the last phrase's, so a verb's last phrase is kifuku unless it is heiban, and
the phrases before it are read as nouns. Phrases that share one group give it
to the whole word, on the card too. Where they differ the word has no group and
`{pitch-accent-categories}` leaves it out; the badge's morae and graph parts,
the reading's morae and the headword's rubies and kana each carry
`data-pitch-category` instead. A ruby read across two phrases that differ keeps
the text colour, and so does the headword where the dictionary's own kana have
more or fewer morae than its reading. The
headword's `.gsm-hoshidicts-expression` carries `data-pitch-category` from the
pitch its reading shows (the pitch accent dictionary first, then the first pitch
that fits the kana it is written in), whether or not it is drawn, and each badge's
`li.pronunciation` carries its own. The switch only sets
`data-hoshidicts-pitch-colors` on the popup host: CSS then colours the headword,
its kanji links and pitch lines (the contour, or the Overline style's line
and hook), and each badge's overline, hook and graph.
The reading kana, badge text and dictionary tag keep their colours. A headword
waits for blurred definitions to be revealed, a focused kanji in a coloured
headword shows a 2 px outline, and forced colours use system colours. The
`--hoshidicts-pitch-{heiban,atamadaka,nakadaka,odaka,kifuku}` variables are
`light-dark()` pairs that keep 3:1 on every palette's cards, header and popup
body; Custom CSS may override them. Other renderers do not declare the setting.

Live metadata changes replace only changed metadata rows or expression ruby,
without another lookup, media request or glossary fill. Note drafts, full cards,
definition tags and deinflection disclosures keep their identity and state.
A focused kanji button defers ruby replacement until blur. The shared visual
context carries current preferences through deferred group changes, local tabs
and Show more; an unchanged delivery performs no metadata rebuild.

![Default frequency pill inside the primary result](assets/metadata-popup.png)

## Lookup statistics and definition blur

The reader displays a result before dispatching its independent statistics and
optional Anki maturity requests. Lookup statistics retain their serialized
descriptor-plus-term/reading-row transaction; neither the reader nor the worker
scans the statistics collection. See [lookup statistics](lookup-statistics.md)
for local recording, revision adoption and backup behavior. Lookup counts never
contact an external application; retired corpus connection settings are ignored.

`definitionBlurCountEnabled` (stored as `definitionBlurEnabled` before #401,
which still migrates from older records and backups) remains the count criterion and requires
`showLookupCounts`. The independent, default-off
`definitionBlurAnkiMature` and `definitionBlurFrequencyEnabled` criteria
combine with it through the shared `definitionBlurQualifies` OR rule. Anki's
subject is the logical request's first canonical expression. Frequency uses a
request-owned snapshot of the primary result's canonical frequency groups, so
tab projections, Show more, Note refresh and Back reuse the same evidence.
Native kanji entries remain outside term blur.

The pure `definitionBlurFrequencyEvidence` helper is shared by the reader and
Design preview. It accepts only positive finite native `frequency.value`
numbers from the selected enabled dictionary; rendered labels are never parsed.
Automatic order maps `occurrence-based` to descending and `rank-based` or
undeclared metadata to ascending. Ascending compares the minimum value at or
below the threshold; descending compares the maximum value at or above it.
Missing, disabled, unavailable and nonnumeric sources fail open.

The worker answers both duplicate membership and `hd_anki_maturity` from one
local index, independently of the Anki mutation queue and dictionary engine.
The `ankiDuplicateIndex` storage key holds a snapshot, refresh attempt and
revision counters. Each word row is exactly `[wordKey, maturityFlag,
sortedNoteIds]`; rows never retain note fields, note-type names, deck names or
card data. The index is derived state and is excluded from backups.

`hd_anki_word_status` answers a page's batch of headwords from rows held in
the worker's memory, using the first Anki Template's source with **All of Anki**
scope regardless of its mining duplicate scope. Reading → Word highlighting →
**Other note types** (`wordHighlightNoteTypes`, #700) adds note types to that
source, each with the field that holds its word, for notes outside the
Template's note type and the recognised Kiku, Lapis and Senren families, such
as a premade core deck; mining's duplicate checks never read them, and a note
type or field Anki no longer has is skipped at the next refresh. Enabling word
highlighting adds that source to the existing index refresh lifecycle; it
shares a snapshot if mining already uses All of Anki and no other note types
are named, and disabling highlighting removes a source that mining no longer
needs. No second scheduler or storage key is involved.
Status batches never read storage or contact Anki: each headword resolves to
`known` (a mature row), `learning` (an immature row) or `unknown` (no row), and
the reply carries those rows' `rowRevision`. A source with no cached snapshot
— a different Template source, or no Anki configuration — answers
`{ revision, statuses: null }` so the reader treats word status as unavailable
rather than a page of unknown words. The worker sends
`hd_anki_word_status_changed` to every reading tab (`hachidori-anki-content`)
so content scripts re-read status for the headwords already shown rather than
resegmenting. After a row change (an add, a click-time repair or the 30-minute
refresh) it carries the new `rowRevision`. Confirmed writes update both applicable
snapshots in one storage write; live duplicate repairs affect only their own scope,
and external changes reach highlighting on its next refresh.
It carries `revision: null` when
the evidence itself changes: for another Template source (whose rows arrive
with its first pull), when a linked browser's link completes its hello (on
connecting and reconnecting), and on unlinking. Revisions on either side of a
`null` count different rows and cannot be compared. While hosting, the same
signal goes to
linked browsers over the sharing socket as a `word-status` frame; a linked
browser forwards the batch to its host (which owns the evidence) and relays
the host's signal to its own tabs. [Word highlighting](#word-highlighting)
paints these statuses on the page.

The selected scope is one of the exact configured note type across all decks,
the exact configured deck and its subdecks across recognized note types, or all
of Anki across recognized note types. The configured destination is always
recognized; Kiku, Lapis and Senren-compatible note types are recognized from
their actual fields and templates. Only direct plain `{expression}` fields
enter the index. Operator-named fields remain excluded.

![The dynamic duplicate scope and duplicate policy selectors](assets/anki-duplicate-index-settings.png)

The dedicated `hachidori-anki-index` alarm refreshes the complete index when
the source changes and every 30 minutes while Anki mining remains configured.
Recording the attempt and next alarm before network I/O prevents worker
restarts from repeatedly retrying unavailable Anki: a pull records its outcome
on the attempt when it commits or fails, and only an attempt that never
recorded one — its worker or host stopped mid-pull — is due immediately on the
next worker start. Startup restores a missing alarm without resetting its due
time; an overdue attempt runs once. Triggers share one in-flight refresh.
Source changes invalidate old membership immediately, while policy-only
changes retain it. In overlay mode, and in any host without `chrome.alarms`,
the worker keeps every one-shot alarm on its own timers, because the Electron
host's `chrome.alarms` records alarms but never dispatches `onAlarm`.

A refresh resolves the scoped IDs and mature subset with `findNotes`, then
loads those IDs through `notesInfo`. Maturity means a review card outside
relearning with an interval of at least 21 days, matching
[Anki's mature-card definition](https://docs.ankiweb.net/getting-started.html#card-states).
A short-lived worker launched by the existing Anki offscreen service performs
that work and returns only compact rows. The complete replacement is built
outside the background storage queue, then its source and reserved revisions
are rechecked before publication. A repaired miss or confirmed write that
races a pull causes an immediate replacement refresh instead of losing the
new row. Failures retain the previous successful snapshot; a successful empty
result clears it.

Every mining flow uses the same lookup. In Prevent mode, popup readiness first
peeks at that canonical index using only the term and current configuration
digest. A warm positive exposes **View in Anki** with its exact note IDs without
Anki discovery, field rendering or any Anki request. A miss remains unknown and
falls through to the normal status and preflight path; its scoped live lookup
verifies the direct fields against Hachidori's exact word key, calculates
aggregate maturity and inserts a found row. A true miss creates no negative row.
AnkiConnect polls its socket on a timer, so each request costs one poll interval
and parallel requests serialise: discovery is one `multi` batch (`deckNames`,
`modelNames`, `modelFieldNames`), and the live lookup batches its candidate and
mature-subset `findNotes` searches before the single `notesInfo` stage. In deck
and All of Anki scope, the lookup and the complete refresh first read
`modelNamesAndIds`, then every other recognized note type's fields in one
`multi`; note-type scope skips both. Both
index paths judge maturity on the same scoped card search, so in deck scope a
note is mature only through a mature card inside the configured deck.
Other duplicate policies retain their full preflight because Add duplicate and
Overwrite require live validation beyond membership.

A popup asks for every pending result of one Template in a single
`hd_anki_preflight_batch`, so its readiness costs a fixed number of requests
however many results it shows. Snapshot hits still answer locally. The misses
share one live lookup, deduplicated by word key: its search ORs every word
under each recognized note type and direct field, and the deck filter wraps
the whole union. `notesInfo` then narrows each word to the notes holding
exactly its key, with that word's own maturity. One `canAddNotesWithErrorDetail`
validates every result that needs Anki's add check: those without a duplicate,
and all of them in Add duplicate. Each result receives exactly the reply a
single preflight gives it, including refusals that belong to it alone, such as
an empty first field or a cloze rule. Overwrite and a destination the index
cannot key keep their per-result checks, because they need each target's
`notesInfo` or Anki's own `dupe:` identity. Submission is unchanged.

Clicking **View in Anki** forces that same scoped live lookup before opening the
Browser. It replaces stale IDs in the canonical row, or removes an empty row and
returns the popup to normal addability checks; unrelated expression searches are
not opened for a known stale positive. Submission independently repeats the
lookup inside the mutation queue, so cache readiness never authorizes a write.
Confirmed adds and overwrites update the row immediately. Overwrite alone reads
`notesInfo` to select an exact configured-note-type target. Cross-type matches
may be viewed or prevented but are never overwrite targets.

Stored HTML stays literal, ASCII case is folded as in Anki's ordinary field
search, and lookup expressions use Anki's default NFC query normalization.
Maturity blur performs cache-only membership checks, including misses, so an
unrelated absent word never contacts Anki. Current visits retain their original
decision when a later snapshot changes, including visits retained for Back.

Each request owns one blur decision and the original first-display deadline.
Frequency can qualify synchronously before the first render. A nonqualifying
frequency leaves enabled count or Anki evidence pending; otherwise the request
fails open immediately. The first count snapshot controls that visit's blur;
later statistics rows cannot reverse it. The first audio result stays held
while definitions are pending or blurred, and the reveal, whether from the
decision, hover, a click, Enter or Space, the deadline or disabling blur,
releases it once. A manual play while blurred spends it.
`HDPopup.createDefinitionReveal` owns the reveal gestures for the reader and
the Design preview. **On click only** (`definitionBlurReveal: "click"`, #598)
ignores hover and has no deadline. A click on blurred definitions is captured,
so it only reveals, and the reader does not scan their words. Their child
elements are `inert` until then. Each `.gsm-hoshidicts-definitions` element (Default's card,
since a list cannot be a button) is a labelled button in the Tab order, and a
revealed one keeps the focus it has; the compact summary is a click target only.
Renderers whose blur filters that element itself draw its focus ring on the
entry or popup, which the filter does not blur (see the theme contract in
[Popup themes](themes/README.md#version-2-view-contract)).
Navigating away cancels only the live timer; Back and persisted `pageshow`
re-arm its remaining time. Revealed requests never reblur. Anki option changes
invalidate pending and completed maturity evidence through an options epoch,
including requests retained for Back, so late replies cannot revive it or
overwrite a current decision. The opt-in does not change the count-only path
when disabled, and unavailable Anki never delays the local lookup.

Settings uses the existing revisioned options queue. Three independent
checkboxes enable lookup count, mature Anki and frequency threshold conditions;
any checked condition can qualify. Count direction and threshold appear only
for the count condition. Frequency exposes one enabled dictionary, automatic
or explicit order and its threshold while retaining an unavailable saved
selection. A paused notice links to the count recording toggle when recording
is disabled. Any active condition shows the common reveal controls. The Design
preview passes fixed count, maturity and native frequency samples through the
same helpers, reveal gestures and timer without making lookups or Anki requests.

## Word highlighting

Settings → Reading → **Word highlighting** (#520) is always available.
**Highlight words by Anki status** (`wordHighlightEnabled`, off by default)
is the runtime switch, together with Enable lookups. Turning it off keeps
the other settings:
one switch per status (`wordHighlightUnknown` and `wordHighlightLearning` on,
`wordHighlightKnown` and `wordHighlightIgnored` off) and the style
(`wordHighlightStyle`: underline, text colour or background).

`word-highlights.js` runs in every frame beside `content.js`, which supplies
how page text is read (`content-scan.js`): the blocks whose own text includes
Japanese, and each block's runs as a hover scan reads them, with ruby readings
and other opaque text left out, whitespace collapsed and CJK segment breaks
dropped. A run ends where a hovered word ends, at a `<br>`, a block separator,
a nested block, a control or a preserved line break. Text in editors and text
fields, inside open shadow roots and Google Docs' imposter is not marked.

An `IntersectionObserver` with a margin of one viewport watches the blocks,
and a `MutationObserver` over the document notices text that arrives, changes or
leaves. A mutation re-reads only the block whose own text it changed, so a line
appended to a list leaves the wrapper around it alone even when the wrapper has
text of its own. A block within the margin has its run boundaries found in one walk; the
runs within the margin themselves are found by bisection along the block's
direction (down, or across for vertical text; a block set in columns is checked
run by run), at most every 100 ms while the page scrolls, and only their
characters are read. So a long page, or one huge block such as an Aozora Bunko
novel's `<br>`-separated lines, keeps ranges only near the viewport. That
matters beyond the work saved: Chrome revalidates every registered range
whenever any highlight changes, the hover's source highlight included. Text that
leaves the margin keeps no ranges, and its segmentation stays cached.

Each run is cut into sentences of at most 128 code units, cut at a clause break,
since a hover can wait behind the chunk being segmented. They go through
`hd_segment` in batches of up to 32 chunks or 2,048 code units, one batch in
flight per frame, and are cached by their exact text (the latest 4,096), so
repeated texthooker lines and redrawn subtitles cost nothing. A reply from
another engine generation is discarded with the cache. A dictionary change, or
a scan length, frequency or Use the personal dictionary change, segments the
shown text again, and each run keeps its marks until its new segmentation
arrives. Each batch carries the hover's frequency options and its
`personalDictionary` flag, so with the personal dictionary off its words are
not split out at all.

Status comes from `hd_anki_word_status`. Its first request carries no
headwords. Without an index (`statuses: null`), a nonempty manual known/ignored
list supplies statuses and other dictionary words count as unknown. With
neither source, the page stays unsegmented and unmarked. An available index
supplies the headwords of the spans shown in one batch:

- A headword marked as known or ignored (below) takes that status instead of
  its card's.
- A span takes the status of its first candidate, the popup's first result.
  When that is unknown, a candidate whose reading, or kana headword, is the
  surface text lends its status (かわいい against 可愛い).
- An unknown span whose alternative split runs around a function word
  (今日は as 今日 + は), and whose content words are all known, learning or
  ignored, is marked as those words. A compound of content words alone (学生
  as 学 + 生) keeps its own status.
- Function words and spans without Japanese stay unmarked.

`hd_anki_word_status_changed` re-reads the statuses of the words shown without
segmenting again, unless they were all read at its revision; a read of new
words alone does not count, since it can be answered at a revision whose
signal is still on its way. A newer signal makes an answer still in flight
stale.

Each status has one `Highlight` (`hd-word-unknown`, `hd-word-learning`,
`hd-word-known`, `hd-word-ignored`) at priority −1, so the hover's source
highlight paints above it. A word's ranges are `StaticRange`s, one per text node it covers, so ruby
readings stay unmarked and the page's own mutations do no range upkeep. A
status switched off is unregistered, not recomputed. The page's DOM never
changes: only the frame's popup host is added, once the frame shows Japanese
text, because the marks take its palette; a frame without Japanese text near
its viewport sends nothing. A mining screenshot unregisters the marks while it
captures, and Toggle word highlights (a keybind action and a browser shortcut)
hides and shows a frame's marks until it reloads or highlighting is switched
off. The page's own scripts can read
`CSS.highlights`, so a page can see which of its words are marked and how.

`content.css` draws unknown with a solid line, learning dashed, known dotted
and ignored with two thin lines, so a status never depends on colour alone. An
owned document sheet colours them with the popup palette's error, warning and
success colours, and ignored with its faint text (`--hoshidicts-text-faint`,
the content colour 56% into the base), or the default palette's for a renderer
without them, moved toward black or white
until a line reaches 3:1 against the page background, or text 4.5:1;
backgrounds are tinted at 34%. The page background is the body's or the root's,
otherwise the canvas, so text a page paints on another background inside them
gets colours legible against its main background. Under forced colours Chrome
paints every highlight in Highlight and HighlightText whatever its author
colours, so the sheet applies only outside `forced-colors: active` and the line
styles tell the statuses apart. Only the text box behind a word is painted
Highlight there, and HighlightText is the page's Canvas colour, so the line
moves up to 0.12em below the baseline, just under the glyphs, where it stays
inside the box rather than merging into the page below it. Two lines do not
fit there, so an ignored word is marked by its box alone.

### Mark as known and Ignore

The popup's **Mark as known** and **Ignore** buttons and the Mark word as known
and Ignore word keybinds set the current entry's headword, the popup's own
`expression`, to that status in the `wordStatusOverrides` record, or clear it
when it already has it; no Anki note is involved. The record is `{ revision,
known: [headword…], ignored: [headword…] }` (`word-status-overrides.js`, shared
by the worker, the reader, backups and debug info). The service worker owns it:
`hd_word_status_override { headword, status }`, with `status` `known`,
`ignored` or `null`, runs in its storage queue and changes only that headword,
so writes from several tabs compose without a base revision, and a repeated
change writes nothing. Each reader takes the record from its storage events,
which arrive in commit order, so it adopts each one whatever its revision, and
re-marks the words shown from the statuses already read, without segmenting or
asking the index again. The record is in backups and shared like the other
user data (below): a linked browser's change goes to its host, which owns the
record, and comes back through the mirror.

Settings → Word highlighting → **Known words** accepts one dictionary-form
word per line. **Mark as known** sends `hd_known_words_add { text, profileId? }`
through the same storage queue. `withKnownWords` trims each line, skips blanks
and duplicates, appends new known words and removes those words from ignored,
preserving the other marks and languages. The whole batch is one revision and
one write; an already-known batch writes nothing. The reply's `added` count
drives the confirmation. Failed submissions keep their text for retry, and a
pasted draft must be saved or cleared before changing the edited language.
This uses the existing backup and sharing record, with no new storage format.

`word-highlights.js` adds the two toggle buttons (`aria-pressed`) to each
entry's action row after its Anki and pronunciation buttons, and moves them
with the shown result in the pinned header, while Highlight words by status
is on. Only Default's stylesheet styles them; with another renderer the
keybinds act alone. The keybinds are browser shortcuts too, like the other
popup actions, and either acts only on an open popup's current entry.
A failed write names its error in the button's label until it is pressed
again, and the stored record alone decides which button is pressed, in every
tab at once.

## Lookup response boundary

The native bridge rejects lookup text, primary reading, and frequency-dictionary
options above 4 KiB of UTF-8; term traces above 32 steps; a raw glossary above
8 MiB; and aggregate copied lookup strings above 32 MiB. It claims each string's
bytes before allocating its wire copy. The same copy pass detects control bytes;
only replies that need full control escaping use the serializer's larger
worst-case allocation. JSON serialization preserves every control byte, including
NUL, and independently rejects native responses above 32 MiB.

The engine service also checks the complete serialized public reply, including
its type, correlation ID, generation, and payload, against 32 MiB. A conservative
length bound avoids serializing ordinary native results twice; near the boundary
it measures the actual UTF-8 JSON without truncating fields. Invalid native
response envelopes fail instead of masquerading as successful misses. Correlation
IDs remain intact whenever the bounded error can fit; an ID that cannot fit even
that error is refused before lookup and receives a null ID. Shared error framing
also covers service-worker relay, offscreen busy/queue, and worker failures that
occur before the engine handler, without remeasuring successful relayed results.

An oversized or failed lookup leaves the loaded generation usable. The content
script clears the failed request's popup, but an older failed request cannot
hide a newer result. These are lookup transport bounds, not archive-size,
dictionary-entry, source-document, or media-count product limits.

Structured glossary traversal uses explicit frames, so valid content has no
renderer-imposed nesting-depth limit or JavaScript call-stack dependency. It
still rejects more than 1,048,576 visited values per glossary. Containers,
wrappers, and ignored values consume the same per-glossary traversal budget as
rendered text and elements; ordinary unknown-wrapper child text and literal
glossary fallback remain supported. A glossary that exceeds that work budget is
omitted without clearing the surrounding entry or other dictionary cards.

Inside each dictionary card the markup and CSS are Yomitan's (#364). Each
term-bank row is an `li.definition-item[data-dictionary]` in the card's
`ol.definition-list`, with its tags in `.definition-tag-list`. Its glossary
array becomes `ul.gloss-list[data-count]` with one `li.gloss-item` per element
Yomitan displays, each a hidden `.gloss-separator` and a `.gloss-content`: a
string's newlines become `<br>`, an image glossary shows its description, and
`.gloss-content { white-space: pre-line }` breaks lines inside structured
content. Form-of `[term, rules]` elements are skipped as Yomitan's translator
consumes them. As in Yomitan's `_appendStructuredContent`, a container of
Japanese text gets `lang="ja"` unless a dictionary set a language above it;
glossary strings use the same detection rather than Yomitan's fallback to its
profile language, which would label English glosses as Japanese for assistive
technology. The headword and kanji glyph are `lang="ja"`, so the page's language
never picks their Han forms. The glossary rules in `reader.css` follow Yomitan's
`display.css` and `structured-content.css` at their original specificity, so a
dictionary's own styles still override them, with Yomitan's variable names mapped
onto the popup palette. Hachidori keeps its per-dictionary cards, the monochrome
image mask, table scrolling, failed-image labels and 1em-per-pixel image boxes at
its 16px text. A disclosure table's scroller includes the disclosure indent, so
dictionary-authored negative margins can extend into it without clipping the
first column. The Anki export keeps Yomitan's own Anki shape (one element bare,
several as a list) through the renderer's `layout: "anki"` option.

Definition tags follow Yomitan's tag banks (#426). Tag, rule and kanji reading
lists split on U+0020 only, as Yomitan's `_splitField` does, so Jitendex's
`special reading` (U+00A0 inside) stays one tag. The importer keeps every
`tag_bank_*.json` row in the imported `index.json`'s `tags`, and `hdw_tags`
returns each term dictionary's rows. The engine service reads them once per
generation and gives every `hd_lookup` and `hd_lookup_dictionary` glossary a
`tags` array built as Yomitan's translator builds it: each name is looked up by
its part before `:`, one the bank lacks is category `default`, a repeated name
is listed once, and the list is sorted by `order`, then name. `definitionTags`
stays as the engine wrote it. The renderer draws `glossary.tags` with
`data-category` and the notes as `title`, and the Anki `{glossary}` label and
`{tags}` and the API's `definitions[].tags` read the same array. A reply without
`tags`, from an older sharing host, is drawn from `definitionTags` as category
`default`. A dictionary imported before the tags were stored has none until it is
imported again, and looks as before.

Definition tags look as Yomitan draws them (#604): each is Yomitan's `.tag`, a
bold label 11/14 the size of the text beside it, filled with Yomitan's colour for
its category (`display.css` at yomidevs/yomitan@d3c54c1). As in Yomitan's
`createTermEntry`, a definition's tags end with its dictionary's tag, category
`dictionary`, labelled with the dictionary's display name and titled with its
canonical title. A card holds one dictionary, so only its first definition has
that tag, as with Yomitan's **Compact tags**, and the card has no title line.
`reader.css` takes Yomitan's light colours in a light palette and its dark ones in
a dark palette through `light-dark()`, whatever the palette's own colours; the
grammar row and kanji tags keep their palette's pairs. Yomitan's white or
`#f1f1f1` label is below 4.5:1 on some of its colours (1.95:1 on its light
`expression` orange), so each of those is darkened, keeping its hue, only as far
as 4.5:1 needs. The High contrast palette darkens Yomitan's dark colours as far
as a white label needs for 7:1, as its text has. Custom CSS can set the
`--tag-*-background-color` variables on `.gsm-hoshidicts-popup`, for example to
Yomitan's own values; High contrast keeps its own unless the rule also names
`:host([data-hoshidicts-theme="high-contrast"]) .gsm-hoshidicts-popup`.
Forced colours draw each tag's outline.

Headword furigana follow Yomitan's `distributeFurigana`: the kana in a
headword anchor its reading and each run of other characters takes the share
between them. Where the kana leave more than one split, `segmentFurigana`, like
Yomitan, puts the reading over the whole word: 好き嫌い could be 好(す)き嫌(きら)い
or 好(すき)き嫌(ら)い. The engine service gives an `hd_lookup` or
`hd_lookup_dictionary` result a `term.furigana` split from its kanji's KANJIDIC
readings (`kanjiFurigana`) where that differs from the local split. Where the
kana leave more than one split, it is the one split that reads (#459). Then
each run of two or more kanji is read one kanji at a time when exactly one split
of its share reads (#605):
二十四時間 is 二(に)十(じゅう)四(よ)時(じ)間(かん), where Yomitan puts にじゅうよじかん
over the run. A run that no split reads by KANJIDIC, such as jukujikun (今日
きょう), 日本 にほん (KANJIDIC has no に for 日) or a run with a digit (２人 ふたり),
is read again with Jitendex's kanwa data (below); a run that two splits read
keeps one ruby. A
kanji reads as an on'yomi, or as a kun'yomi's stem, stem and okurigana,
masu-stem (す.く: す, すく, すき), or stem with the start of its okurigana where a
word leaves the rest unwritten (う.える: うえ in 植木 うえき), each also with
rendaku (a voiced ち or つ also as じ or ず: 世界中 せかいじゅう) and with a final つ,
ち, く, き or り as っ; 々 reads as the kanji before it, and a digit or letter never
reads by KANJIDIC. The second reading (#641) adds kanwa's character readings
that KANJIDIC lacks, among them numerals and letters (２ ふた, so ２人 is
２(ふた)人(り)), and its compound readings. A compound reads either one part per
character, as 日本 に|ほん, which splits 日本 and 日本語 にほんご, or as a whole, as
今日 きょう, which keeps one ruby inside its run: 今日中 きょうじゅう is
今日(きょう)中(じゅう). A compound reads with rendaku too (助太刀 すけだち is
助(すけ)太刀(だち)). Where several splits read, those that read the most
characters by compounds count, as Jitendex reads a known compound before its
characters, so 河原者 かわらもの is 河原(かわら)者(もの) although 河 か and 原 わら
also read it; two that read as many keep one ruby. A run of kanji that kanwa
reads only as one whole compound (文字 もじ), or cannot read, is read a third
time (#789): every kanji by its forms but one block of the run, which takes the
rest of the reading, so 景色 けしき is 景(け)色(しき), 親父 おやじ is 親(おや)父(じ)
and 乳母車 うばぐるま is 乳母(うば)車(ぐるま). The shortest block that reads counts
(目論見 もくろみ is 目(もく)論(ろ)見(み)); a form that is only the start of a longer
one, such as a kun'yomi's stem without its okurigana (明 あ of あ.かり), does not
count unless it is an ichidan stem (見 み of み.る), so 明日 あした keeps one ruby,
as does a run that two blocks of one length read (河原 かわら) or none reads (今日
きょう). Digits and letters keep kanwa's reading. A run that KANJIDIC reads keeps that split, so
印度 インド stays 印(イン)度(ド) though kanwa reads it as a whole, and 日本 にっぽん
stays 日(にっ)本(ぽん). Every other reply is unchanged. `extension/vendor/kanjidic/kanji-readings.json`
and `extension/vendor/kanwa/kanwa-readings.json` hold the readings; the engine
service imports them as JSON modules and indexes kanwa's compounds as it
starts, off the first lookup's reply, and derives each kanji's forms when it is
first needed.
`scripts/kanji-readings.mjs` regenerates the KANJIDIC table from the archive
pinned in `source.json` beside it; point that pin at a newer jmdict-yomitan
release to update it. `scripts/kanwa-readings.mjs` regenerates the kanwa table
from the jitendex-data commit pinned in its `source.json`, against the shipped
KANJIDIC table, so it runs again after that table changes. The popup headword's ruby,
`{furigana}`/`{furigana-plain}` and the API's scanning parser read the split
through `termFurigana`, which falls back to the local split when a term carries
none, as from an older sharing host, or one that does not spell its expression.
An inflected match's stem and the other words of `{sentence-furigana}` keep the
local split.

Each node-limit rejection reports its exact attempted value and configured
limit. Structural paths remain exact for ordinary content and elide the middle
of unusually deep paths, keeping diagnostics bounded without copying glossary
payload text. The popup adds the canonical dictionary title, stable package ID,
entry/definition position, and bounded term/reading before logging the omitted
definition. Unexpected renderer errors still reach the existing accessible
error and Retry boundary.

Deferred glossary fills and their layout callbacks belong to both the current
lookup request and the current result panel. A newer pending request, a tab
projection, clear, or destroy invalidates obsolete work before it can render or
request media. Initial synchronous renderer errors reach the content-script
catch; later tab, expansion, and deferred renderer errors clear only their
owning current view. Structured node-limit failures instead clear only their
partially rendered definition body.

### External dictionary links

`external-links.js` shares absolute HTTP(S) URL normalization between the classic
glossary renderer and module service worker. Credentials, embedded control
characters, malformed URLs and other schemes are rejected. The renderer retains
its existing 4,096-character href boundary; the gateway adds no product cap.
Current, connected anchors route click/Enter and middle-button activation through
the content script's correlated `hd_open_external` worker request. The captured
URL cannot be replaced by editing the DOM href. Handled nested actions do not
bubble into a second link, and stale anchors cancel native navigation too.

The worker independently validates URL, extension sender and boolean tab
activation, then calls `chrome.tabs.create` once in the sender's browser window,
without an opener, storage queue or engine relay. Normal and Shift activation
open a foreground tab; Ctrl/Meta or middle-click open a background tab unless
Shift is held. Shift deliberately opens a tab, not a separate window. A failed
or missing reply is logged without retry, native fallback or lookup/Note changes.
Safe hrefs and `noopener noreferrer` remain for Copy link and native browser
context-menu commands; those browser-owned commands do not emit routed clicks.
No dictionary frame, fetch, new permission or configurable action is introduced.

### Definition popup chains

Hovering ordinary text inside a rendered glossary opens a child beside that
word; Child popups can ask for the activation key or a click instead (see
[Hover activation](#hover-activation-and-popup-ownership)). The closed shadow
root is resolved with the native shadow-aware caret
API, then the ordinary page scanner's inline, ruby, whitespace, Japanese-only
and scan-length rules build the child query. The complete glossary remains the
sentence and offset coordinate space for mining. Headwords, metadata, compact
summaries, toolbars and controls are not scanned.

Activating a structured internal link uses the same child lifecycle, but keeps
the link's exact query and primary reading rather than its displayed label or
scan offsets. The revisioned `popupNestingMaxDepth` option defaults to 10
children; zero disables child navigation, and a nonnegative safe integer is
accepted without a second product cap. At the configured depth or without
drawable viewport space, activation retains the existing chain without
allocating a pane or sending a lookup. Lowering the depth prunes existing excess
descendants immediately.

One closed shadow host and stylesheet serve the chain. Each lazily constructed
level has a stable object identity, renderer, scoped source highlight, request
token, exact current request, kanji Back snapshot, and Note state. Pruned objects
are retired before clearing their hidden DOM or destroying renderer callbacks;
a late reply cannot acquire a replacement object at the same numeric depth.
The same pending/current source query reuses its child. Leaving definition text
cancels an unfinished hover child; clicked links continue independently.
Another source or a parent tab redraw prunes only that parent's descendants. A
child miss or failure does not dismiss its ancestors. Kanji Back first restores
that child's term request; its next Back closes the child and returns focus to a
connected source link when one initiated the lookup.

Keyboard link activation focuses the child's Back control; mouse activation
does not invent keyboard focus that would block pointer-return pruning. In
`hover` and `activation`, which auto-hide the root, returning to an ancestor
prunes descendants after the normal hide delay, unless a draft, pending Note
append, or deliberate keyboard focus still protects them. In `activationSticky`
pointer movement never prunes a rendered child: entering or resting in an
ancestor, an empty scan there and hovering a non-dictionary link there all leave
it open, as Yomitan's children stay open without "Hide popup on cursor exit". An
unfinished hover child is still cancelled when the pointer leaves its word.
While Hide popup on cursor exit is on, every mode, `activationSticky` included,
prunes on that pointer movement after the cursor-exit delay instead of the hide
delay, with the same protections. In
every mode a primary
press in an ancestor pane retires its descendants at once, focused or not, and
drops a pending definition scan; only an open draft or pending append keeps
them, and Escape still closes that form first. A press on an internal link keeps
the link's own child for its click to reuse or replace and retires only the
branch below it. Pointer
transfer uses actual pane rectangles and narrow connecting gaps, with 80 ms grace
before resuming the current page scan. No layout is read in raw mousemove before
the existing throttle. Like Yomitan, each child is placed from its own source
rectangle: below the word when that fits, otherwise above, aligned with the
word's left edge and clamped horizontally to the viewport, so it overlaps its
parent rather than sitting beside it. For horizontal text, a pane that fits on
neither side takes the roomier one and is shortened to its room, keeping the
gap and viewport padding, so it never covers the text that opened it; roots,
which prefer the space above their page word, follow the same rule. The
configured or session size is therefore a maximum. Layout callbacks start
at their owning level and reposition descendants without redoing ancestor
layout; no ancestor pane is measured for any descendant.
Dirty panes share one animation-frame batch: each runs its own masonry before
one linear placement pass from the shallowest live owner in that same frame.
Width changes can queue a following ResizeObserver batch without losing work
or adding a separate placement frame. A single pane also lays out and positions
in one frame. Direct Note, image and navigation positioning remains synchronous;
renderer destruction, retirement and teardown cancel their queued work.

Popups and the image preview ignore browser page zoom. The content script asks
the service worker for `chrome.tabs.getZoom` at start and again whenever
`devicePixelRatio` changes on resize. It sets the inverse as CSS `zoom` on
those elements, so their lengths stay in unzoomed pixels. Placement multiplies
page client rectangles and the viewport by the zoom factor before clamping.
Pointer hit tests and source highlights stay in page coordinates.

The live **Definition columns** preference defaults to one and supports integers
one through four. Each glossary grid packs cards into its shortest column while
retaining their DOM reading order. Changing columns schedules the existing
owned layout batch for every visible pane; it does not invalidate lookups,
replace the result DOM or close a Note draft.
Cards include padding and borders in their assigned widths. The same resize
observer watches each grid as well as its cards, so a newly narrowed popup can
repack fixed-width cards. Each grid assigns all widths, measures the ordered
card heights, then applies placement, avoiding a forced layout per card.
Local projection disconnects the superseded panel's
observations before registering its replacements; Show more retains current
observations while adding the newly displayed entries.

Term views offer All, nonempty saved groups in their stored order, then
favourite dictionaries that do not already belong to a group. Other
contributing dictionaries remain available through All without receiving their
own tab, and grouped favourites do not receive duplicate dictionary tabs. Tabs
project the already-returned results without changing their order or sending a
lookup; aliases label tabs while canonical dictionary titles and stable group
IDs own their selections. Colliding labels are qualified without changing
membership.
Linked and clicked-kanji requests copy that selection from their source view.
The destination retains it only when it contributes results, otherwise adopting
All; a child's fallback or later selection never rewrites its parent or Back
snapshot. Native kanji entries use the same membership resolver as term tabs.
Content resolves saved group member IDs through the enabled package inventory
using the shared D7 normalizer, including while a lookup reply is pending.

Newer group, alias and favourite changes update the displayed view without
invalidating its lookup token, media or styles. A view that started without a
tab row does not create one when its first favourite or nonempty group is saved;
that row appears on the next lookup. Existing keyed tab buttons keep their DOM
identity and deliberate focus across renames and reordering. When the selected
membership is unchanged, only labels change: glossary cards, expanded Details,
metadata values, source highlights and Note controls remain mounted. Frequency
and pitch aliases use their original per-result canonical title sets, including
for results subsequently revealed by Show more.

A changed or removed selection reprojects the same native results only while
that request is still current and its content is unprotected. Open Note forms,
pending appends, focused content and children (including their initial pending
lookup) defer the latest presentation as one coherent tab row and projection.
Child retirement, settled focus departure and Note close retry that update;
real replacement renders discard it. Safe local projection preserves expansion
and refreshes Note's projected-primary prefill. Native kanji uses its own
original entries, never the prior term's Back snapshot. These local updates use
the existing render-error boundary and owned masonry queue, not a new lookup.
The content owner's normal request boundary also retires detached ancestors
before a local projection can fill a child whose source link still exists in
an obsolete parent popup.

Dictionary revisions, generation, media and style transport remain shared. A
changed accepted engine generation invalidates other level tokens, including
when a restarted engine reports a lower number. A same-generation child leaves
ancestor deferred rendering and resources current. Deduplicated queued media
retains every consumer predicate, so pruning one child cannot cancel a resource
still owned by its parent.

Note drafts stay in each existing renderer, not in a second draft model. Append
success adopts only newer global committed state and queues only the originating
level's exact replay. A parent replay waits while a descendant draft/append needs
its source DOM. Ancestors retained solely to anchor a refreshed child are not
automatically hidden when that child's Note closes; their obsolete asynchronous
callbacks remain invalid. Explicit accepted navigation consumes that level's
old deferred replay. Displayed-view ownership separately permits new linked
navigation from retained parents. A stale parent's tab action replays its exact
request with the selected tab before rendering current dictionary data. Stale
Show more uses the same replay with an expansion intent; repeated actions share
the pending exact request and token, retaining the latest tab/expansion intent.
Current-generation tab changes and expansion remain lookup-free. Neither action
reenables old deferred glossary or media work.

Only this same-view replay preserves live Note controls. It keeps the form
mounted, including a draft opened while the reply was pending, and replaces the
prefill reader for the next open without copying or resetting current values,
pending-save state or selection. Focus follows the response-time owner: a still
focused tab maps to its replacement, while a Note input or focus moved elsewhere
is not stolen. A protected failed or empty replay leaves the draft and retained
navigation usable. These transient replay options are never stored in kanji
Back snapshots. An append from a retired level still succeeds and adopts new
committed state, but never refreshes a new level at the same depth.

![Linked definition chain](assets/nested-definition-links.png)

![Reading controls including maximum child popup depth](assets/nested-lookup-settings.png)

### Compact headword summaries

Design exposes an opt-in compact summary, a snippet count from one through six
(default three), and a preferred canonical dictionary title. Automatic uses the
first eligible dictionary in the current projected result order. The preference
is soft: disabled or unavailable titles remain remembered and visible in
Settings, while the current result falls back without enabling a package or
changing lookup ranking. Unlike frequency and clicked-kanji routing, this
preference is not pruned by package changes.

The existing semantic extractor skips metadata/examples, retains ordered unique
snippets and splits nonempty bullet-separated text. Fallback extraction retains
mixed plain and structured top-level senses in order, expanding
leaf blocks within each sense without discarding its siblings. Semantic marked
glossary sections and the first nonempty list retain precedence. Fallback
leaf discovery shares its budget across senses; exhausted discovery
still allows ordinary text fallback. Empty inline children need no block check.
Each inspected raw glossary is parsed once for text and leading-image selection.
Inline text parts stream
without concatenating unused text or matching/normalizing whole fragments.
One extra normalized code point beyond the 240-point display budget proves
truncation without mistaking a long candidate for a previously seen duplicate.
Adjacent inline parts retain split surrogate pairs and block separators. Native
bounded text-run searches skip empty bullet and whitespace runs without a
matcher call per character. Only each run's boundary needs a surrogate join
check; native pair counting keeps whole bounded runs as strings, building a
point array only when a run needs truncation. Full JSON parsing and necessary
whitespace-prefix scans remain. Only the first meaningful content can
supply the image: text, including zero/false, or an unsupported leading image
prevents searching for a later image. Text/structured wrappers
follow the glossary renderer's dispatch order through shared tag/payload helpers
used by discovery, text collection and leading-image selection. A real line break
separates text rather than becoming a sense leaf. Void/ignored elements cannot
expose hidden child lists or suppress a following leading image; wrapper-selected
text takes precedence over an incidental tag or unused content field.
Ruby annotations and their fallback delimiters are omitted from the plain summary;
the complete definition retains its native ruby markup.
Sanseido-style dictionaries (三省堂国語辞典, 新明解国語辞典 and bilingual
conversions such as sankoku en-jp) name sections with `data.name`. The same
discovery pass that finds marked glossary sections finds their 語義 senses; after
marked sections, each sense contributes only its 語釈 gloss, so sense numbers,
labels, examples and ルビG furigana stay out. A bilingual 語釈 is English, a bare
space child, then the original Japanese; the summary keeps the English half when
the text after that space opens with Japanese. Senses holding only a ⇨ reference
and index entries that are bare sub-headword links contribute nothing, so the
summary moves on as it does for Jitendex redirects.
The preview's discovery, text collection and leading-image walkers use explicit
frames like the glossary renderer, so a deeply nested entry (大辞泉 nests の
more than 25 values deep) still yields its text; each walk inspects at most 512
values, and that budget is the preview's only traversal bound. Existing display
bounds apply only to this preview; native results and complete glossary bytes
remain unchanged. Default-off rendering does not run summary extraction.

A 36px thumbnail uses the existing safe image renderer and generation/dictionary
media resolver. Summary and full-card consumers share one in-flight request and
cache entry. Failed or unsupported images remove the thumbnail wrapper, leaving
a text-only summary; the full card retains its readable image error.
The tiny preview is always expanded; a dictionary's collapsed-image setting
still applies to its unchanged full definition.
Changing enablement, count or source updates only the summary subtree; expression,
Back, Note controls, full cards, focus and child anchors stay mounted. A focused
thumbnail defers its own replacement until the existing focusout flush. Deferred
headers use the latest presentation. Live summary work passes the existing
connected-request boundary before parsing, without adding that check to ordinary
media or layout callbacks. A replaced summary retires only its own media/preview
owner, not another card's current consumer.

The three options use the existing revisioned autosave and highest-revision
delivery. An external off change does not disable a currently focused count or
source control until focusout: Chrome would otherwise blur it synchronously and
discard a pending input-before-change draft. That edit still uses its captured
revision and surfaces a conflict normally; no second draft state is introduced.
Options and dictionary state in one delivery are adopted before summary work:
content invalidation takes precedence, while combined presentation changes apply
once against the new state. Startup uses the same ordering.

![Compact summary with its complete source definitions](assets/compact-definition-summary.png)

### Dictionary cards

Dictionary cards follow Yomitan: each is a plain box whose title shows the
dictionary's display name, and its definitions are always shown. The card is not
a disclosure and has no marker, so there is nothing to open before a definition
can be read.

Collapsing belongs to the dictionary. A structured-content `details`/`summary`
renders natively, closed unless the entry sets `open: true`, and is styled as in
Yomitan: the `details` is indented 1.4em and the `summary` keeps the browser's
own marker with `list-style-position: outside`, so the thin triangle hangs in the
gutter. A dictionary's own scoped `styles.css` can restyle it; Bee's Ultimate
Grammar Dictionary draws its own chevron on its per-source blocks this way.

### Deinflection rules

The engine's Japanese deinflector carries Yomitan's Japanese conjugation rules
at [e7334a9](https://github.com/yomidevs/yomitan/blob/e7334a96106a6c74e6fa75bd33a5ea1219d92712/ext/js/language/ja/japanese-transforms.js)
beside HoshiDicts' own auxiliary rules. They include the historical kana of
[Yomitan #2474](https://github.com/yomidevs/yomitan/pull/2474) and
[#2501](https://github.com/yomidevs/yomitan/pull/2501) (思ふ, 思ひたい, 食べませう,
してゐる), the emphatic -やしない and -やしません, one-character continuative stems
(来 → 来る) and honorifics that match only as a whole word (ございます → ござる).
These forms resolve through the same part-of-speech conditions and traces as
modern forms, and kanji variant normalization composes with them
(讀みませう → 読む). This is suffix deinflection, not a general historical
spelling converter: 思へる and 思ほう do not become 思う, and historical large
つ spellings such as 買つてゐる are not covered. The engine's own test runs
Yomitan's complete Japanese conjugation corpus.

### Deinflection explanation

Each eligible term header has a native, initially closed `details` disclosure.
It reads the raw matched/deinflected endpoints and ordered trace from the engine
response, preserving whitespace and repeated steps with text-only DOM nodes.
Equal or missing endpoints and traces without a nonempty step name produce no
disclosure. This presentation does not change normalization, the result object,
Note prefill, or the trace available to future consumers. Existing native trace
and response bounds apply. The renderer independently limits each visible value
to 4 KiB of UTF-8 and shows at most 31 named steps followed by an omission
marker, so a malformed response cannot create an unbounded popup tree.

The visible summary is the endpoint path. Accessibility labels use the browser's
English, Japanese, or Ukrainian base language, with English for other languages;
backend rule names and descriptions remain untouched. Additional result headers
are still created only by Show more. Tab projection creates a fresh closed
disclosure, and queued toggle positioning uses the existing render-revision,
panel, and request owner, including primary headers outside the result panel.
An expanded primary explanation scrolls inside the toolbar's bounded area;
definitions have a separate scrollport and never pass behind the toolbar.
Note and Back stay beside the headword. The Note form has its own bounded area,
so opening it keeps the focused field reachable even with a long explanation.

## Media response boundary

Media fetches bound the dictionary reference to 1 KiB and path to 4 KiB of
UTF-8. The engine service rejects embedded NUL before passing those references
through the C-string ABI. The native bridge checks the borrowed media view
against 4 MiB before copying it, and the service reads the native error before
interpreting a zero length as a successful missing-file response.

The complete serialized media reply is limited to 6 MiB, including correlation
and error fields. `response-limits.js` shares lookup/media correlation and
failure framing across engine, worker, offscreen, and service-worker paths.
The producer's fixed ASCII MIME prefix and base64 payload permit exact payload
length accounting without another full data-URL serialization; the remaining
envelope is measured as UTF-8 when its conservative bound is insufficient.

These are fetch and message limits, not archive admission rules. Larger media
still imports and strict-loads; only its fetch fails, leaving other media and
lookups usable. A well-formed missing file remains a successful null result.

`hd_media` requires the generation of its owning lookup. The serialized engine
handler checks it after loading and before native extraction, so queued media
cannot accidentally read a replacement dictionary. Only an accepted current
lookup/kanji response adopts the reader's generation; late media or styles
cannot roll it backward. A restarted engine may legitimately report a lower
generation number. The engine compares the term bank `path` with the archive
entry name byte for byte; the handler retries a miss with the NFC and NFD
spellings and the percent-decoded form of the path, because macOS-built
archives store decomposed Japanese names and some converters percent-encode
paths. Entry names in another byte encoding are not recoverable.

Image-source selection is independent of the dictionary supplying the text.
Automatic retains that dictionary's direct media path; an explicit dictionary or
named group supplies enabled, installed candidates in its configured order.
Each requested path falls through independently through the existing shared
cache/queue. A missing source or exhausted group fails normally; it does not
silently switch to Automatic. The effective candidate order owns in-flight
routing, so a changed route cannot publish stale bytes/provenance or start another
fallback. Alias and group-name changes preserve that identity and cached media.
Design's native Image source chooser stores canonical titles and stable group
IDs, with aliases and group names only as labels. Disabled or already-missing
selections stay remembered, including deleted groups. Removing the selected
installed package resets its image selection to Automatic in the same dictionary
state/options commit, with an options revision that rejects stale writers.
An ID-preserving title change migrates that selection to the new canonical title
in the same commit.
Inventory updates preserve a focused selection until focusout.
It uses the existing revision-bound autosave and is independent of the hover and
compact-summary toggles.

Source changes refresh each displayed image in place without reparsing its
glossary, replacing cards, or disturbing a Note draft. Simultaneous group or summary
changes adopt the new route before rebuilding without queuing media for discarded owners;
Note/focus/child deferrals still refresh their retained images. Image-local
attempts retire old success, failure and decode callbacks; Automatic also captures the
route identity at the shared resolver boundary. A failed compact thumbnail can
remount its existing wrapper under a new source while its summary text remains
mounted. Successful alternate suppliers get a small label beside the image,
outside the compact thumbnail's clip, using the supplier's alias and retaining
its canonical title. The image's completion callback positions the new label
with the image, without a duplicate early layout. Alias-only changes still
schedule their own layout and do not request media again.

The latest image context stays separate from deferred tab/text presentation
and survives local tab projection. Route changes enter the connected-request
boundary even while Note or a child protects that projection. Retained stale
parents may update existing labels but cannot admit new image work. A focused
image remains keyboard-focusable while its old URL is removed; preview reloads
resume only an undismissed owner, never a preview closed by failure or scrolling.
Once focus leaves, a failed image drops that temporary tab stop.

![Alternate image supplier beside the unchanged definition](assets/popup-image-source.png)

The reader separates reusable image resources from DOM ownership. Pending
fetches dedupe by generation, canonical title and normalized path; successful
data URLs stay reusable across hovers, including a fetch completing while the
popup is hidden. Missing or failed fetches are not cached. Package-content
changes and teardown drop cached resources and pending ownership; alias and
favourite edits preserve them. Job identity prevents an old completion from
removing or populating a newer same-key job. Styles similarly own their exact
request, even when a restart reuses the numeric generation.

Inline image sizing retains the source's existing width range (0.1–1,024 px or
0.1–64 em) and 10,000% sizer-padding maximum. The bounded percentage sizer is
the sole aspect-sizing rule: a second raw CSS `aspect-ratio` could bypass it
and make a one-pixel-wide image millions of pixels tall. Ordinary dimensions
and preferred/em sizing retain their previous geometry. This limits rendered
geometry, not imported image bytes or native dimensions.

A term bank's image `width` and `height` are Yomitan's preferred size, and
Yomitan's importer stores the media's natural size beside them. hoshidicts
keeps the raw bank, so an image that declares only one side (日本国語大辞典's
accent labels give only `height: 1.2em`) keeps that side and takes the other
from the decoded image's aspect ratio, within the same bounds. Until the image
decodes it reserves a square of the declared side. The image layer's margin
and padding are pinned inline: Yomitan paints that layer on a `<canvas>` that
no dictionary `img` rule reaches, whereas such a rule would shift or grow
Hachidori's `<img>` inside its clipped box.

Preferred-height width calculation keeps its original finite positive result.
Only an intermediate zero or infinity retries the other multiplication/division
groupings before the existing display-width clamp. This recovers representable
widths lost to floating-point overflow/underflow without changing ordinary
rounding or adding a new dimension limit.

Image fulfillment, failure and load/error callbacks require a connected image
in the current request and result panel before changing DOM or repositioning.
Failures expose the image's alt text and a readable message outside the image's
possibly tiny dimensions; a later hover retries. Back reuses its saved result
snapshot unless the generation or dictionary contents changed, in which case
it replays the exact saved request before restoring focus. Presentation-only
edits do not force a native Back lookup.

![Readable dictionary image failure with the surrounding definition intact](assets/media-failure.png)

The media scheduler and cache use the pinned source's runtime bounds:

| Resource | Limit |
| --- | --- |
| Active media jobs | 4 |
| Total admitted jobs, including active jobs | 128 |
| Successful cached entries | 64 |
| Cached decoded media bytes | 16 MiB |
| Active request deadline | 4 seconds from dispatch |

Cache hits move entries to the newest LRU position. Exact byte and entry limits
are accepted; insertion evicts the oldest until both bounds hold. Decoded-byte
accounting uses the engine's base64 length and padding, without decoding or
copying image payloads. This is a cache-reference budget, not a bound on all DOM,
decoded-image, or browser memory. Data URLs cannot be revoked; eviction drops
the cache's reference without invalidating an already rendered image.

Queued jobs have no timer until dispatched. Current same-key consumers may
reattach queued jobs; obsolete queued jobs are skipped before dispatch and
pruned before rejecting a newer request for lack of capacity. Already-started
valid resources may still finish while hidden. Content/generation invalidation
and teardown detach the queue before settling old jobs. Settlement releases
timers and owned capacity exactly once, so late replies after timeout or
invalidation cannot publish bytes or disturb replacement jobs. Chrome runtime
messages already sent cannot be aborted: the deadline bounds logical ownership
and waiting, not underlying native execution.

Hovering or keyboard-focusing an image lazily opens one larger, fixed preview.
Design → Definitions → Image hover preview (`imageHoverPreview`) chooses
`large` (default), `off` or `all`. `large` skips inline glyphs, meaning images
sized in `em` or at most 32px on both sides, such as dictionary brackets and
labels drawn as SVG; `off` opens no preview on hover or focus. The view reads
the option at each request, so a change applies to the next hover. Collapsed
images still expand inline on hover and focus through CSS.
It is a sibling of the popup inside the same closed shadow root, so it inherits
the palette without being clipped by the glossary card or popup scrollport.
The preview copies the original image's exact current source and alt text; it
does not resolve media again or change inline dimensions. The shared positioning
function clamps it to the viewport with an 8-pixel margin. Pixelated and
monochrome presentation are retained: a monochrome image is drawn in the palette
text colour by a layer masked with the image, in the card and in the preview.
Under forced colours the masked layers paint `CanvasText`, so Windows contrast
themes keep the glyph visible in both places.
Reduced motion disables the animation.

Design → Definitions → Compact glossaries (`glossaryLayoutMode`) is Yomitan's
`general.glossaryLayoutMode` with its stored values `default`, `compact`
(Compact popup) and `compact-popup-anki` (Compact popup and Anki). Both compact
values look the same in the popup. `createPopupAppearance` sets
`data-hoshidicts-glossary-layout="compact"` on the popup host, and
`render/reader.css` applies Yomitan's compact rules to the unchanged glossary
markup: a definition's plain glosses, with their tags, and the items of a
structured `ul[data-sc-content="glossary"]` share one line. The grey
`--compact-list-separator` (` | `) between them is generated content with empty
alternative text, so screen readers read only the list items; the zero-size
`.gloss-separator` space keeps copied and scanned plain glosses apart. Examples,
notes, tables and structured tag rows keep their own lines. Where a palette's
faint text is below 3:1 against the card, the bar uses its muted text colour.
The reader and the Design preview relayout masonry on a change without
re-rendering, so Note drafts and child popups survive it. Only Default's
stylesheet has the rules, and Anki notes never load it.

Compact popup and Anki also writes Anki glossary fields as Yomitan's
`compact-popup-anki` does (yomidevs/yomitan@67db60d): a term-bank row with
several glossary elements joins them with ` | ` instead of a list
(`default-anki-field-templates.handlebars` L25-L26), and the field carries
`anki-compact-gloss-style.js`'s rules scoped to `.yomitan-glossary`, so a
structured `ul[data-sc-content="glossary"]` shows on one line. It is part of
the checked Anki configuration, as Smaller Anki cards is. Smaller Anki cards
resolves those rules like any dictionary CSS: a list or list item the cascade
shows inline is written inline, so the field reads
`to live on (e.g. a salary) | to live off | to subsist on` without bullets.

Each popup owns one requested preview image, including a still-loading image.
A load may resume only that current intent: it cannot replace a newer
focus/hover preview or revive one dismissed during loading. Leave or blur
dismisses the appropriate owner only when neither hover nor focus remains.
Image failure, tab/view replacement, same-level pending navigation, settings invalidation
and teardown dismiss it regardless of those interaction states. Hover scrolling
closes the preview; keyboard-induced popup scrolling repositions a still-visible
focused owner.
There is no document-wide observer, polling or per-image observer.

Keyboard focus (`:focus-visible`) and editing inside the popup protect its view
from page hover and dismissal, and keep a focused child when the pointer
returns to its parent. Focus left on a mouse-clicked button, including Audio
after playback, does none of these. Page selection changes are different: while
anything in the popup has focus, a change is the popup's own. Pressing a link
in the popup moves the selection into it, which Chrome reports at the host's
place in the page, and the link's focus keeps a selection lookup's popup open
for the click. Genuine focus departure rearms hover dismissal. Focusout waits
for removal/focus transfer to settle so replacing a focused Note form cannot
schedule dismissal of its refreshed result.
A control that disables itself while it works, such as an Anki action or the
lookup failure's Retry, loses focus without the reader leaving, so its
focusout schedules no dismissal either.
Escape, outside clicks and a new lookup still explicitly dismiss or replace the
view. Real-WASM and Chrome checks import genuine AVIF and SVG resources and
verify exact bytes, MIME types, decoded dimensions and preview source reuse.

![Keyboard-focused dictionary image enlarged outside the glossary card](assets/image-preview.png)

## Clicked-kanji navigation and Back

Design's clicked-kanji selector chooses a source and capability: one dictionary,
or a dictionary group by its stable ID like the Image source chooser. An explicit
term source is restricted before native ranking and result limits.
A selected term lookup filters the engine's already-loaded query by its exact
dictionary path instead of reopening term and metadata dictionaries per click.
The engine resolves that path from its own loaded set, so a disabled, missing or
unloaded package answers nothing without a storage round trip per request.
Frequency and pitch metadata still come from every loaded metadata dictionary.
A disabled selected source keeps its saved title and capability, while lookups
fall back to native kanji until it is enabled again. Removing the source or its
selected capability clears the choice. A missing or empty selected source also
falls back to native kanji. For an enabled native source with no matching entry,
the already returned automatic entries supply that fallback without another request. A terminal native miss
retires that popup level; a protected same-view Note refresh retains its draft.
Obsolete replies cannot dismiss or replace a newer view.

A group resolves to its enabled, installed members in group order, each with its
own capability (native kanji entries when the package has them, otherwise its
term entries); members with neither are skipped. A click asks every member at
once: one `hd_kanji` when any member is native and one `hd_lookup_dictionary`
per term member. The replies merge in group order, entries sharing an expression
and reading combining their cards as an ordinary lookup does, and each native
entry becomes one structured card (tags, On/Kun readings, ordered meanings and a
Details table) through the renderer's `kanjiEntryGlossary`, wrapped by
`kanjiEntryResult` in a complete engine term result (the character with an
empty reading, rules and tags, no trace and a zero score) so Anki mining, lookup
counts and blur treat it like any other term card. The term view then
shows the members as tabs: All first, then every member with an entry, in group
order, in place of the reader's group and favourite tabs; live presentation
updates keep that scope. A group whose members all miss falls back to the
automatic native entries already returned, and a term-only group asks for them
only after every member misses. Removing the group resets the option to
Automatic in the same dictionary-state commit, as a removed dictionary does;
renames and membership edits keep the reference.

![A clicked-kanji group with one tab per member](assets/kanji-group-popup.png)

Settings → Dictionaries → Details → **Only show for clicked kanji** stores
`kanjiClickOnly: true` on the package row; off, the row has no such field. It
belongs to the package, like its display name, so it holds in every profile and
survives updates, reimports and backups. While any loaded package has it, the
engine service names the other packages in the native `dictionaries` selection of
each `hd_lookup` and `hd_segment`, so the kept package gives ordinary lookups,
links, the search page, word highlighting and the Relay API's term entries no
results, frequencies or pitches. `hd_lookup_dictionary` and `hd_kanji` read it
as before. It is not offered as a sorting or blur frequency dictionary. The
switch never changes the clicked-kanji choice: the row says when no click would
open the package and links to Design.

![Only show for clicked kanji in a dictionary's Details](assets/kanji-click-only-setting.png)

![食 scanned without the switch, scanned with it, and clicked with it](assets/kanji-click-only-popup.png)

Back stores the exact term request and its current tab, expanded-results flag,
scroll position and disclosure states as data, not detached DOM or renderer
closures. The renderer-owned capture accessor follows local tab changes and is
cleared when the view is retired. Matching content and tab membership restore
open deinflection, structured and IPA disclosures.
Lazy IPA is populated before the restored layout. Changed content cannot inherit
unrelated disclosure states; a changed generation replays the exact request.

Scroll restoration runs once after deferred glossary bodies and masonry, only
for the current projection and while the reader has not deliberately scrolled.
Later tabs do not inherit it. Ordinary retained renders do not read scroll while
their replacement panel is empty: that layout flush can clamp a bottom Note's
scroll before its content is rebuilt. The content scrollport owns the saved
reading position. The existing highlight, toolbar positioning,
exact clicked-kanji focus target and previous Back chain remain intact.
Moving the toolbar to the other edge after a viewport resize preserves deliberate
tab or Note focus, including the existing draft selection.

Back also leaves the kanji request it closes ahead of the term request it
restores, as Yomitan's `DisplayHistory` keeps the entry Back leaves as the next
one (#609). Navigate forward in history (Alt+F by default, as in Yomitan)
reopens that request as its click did: it asks the engine again and shows the
view from its top with Back focused. It is the same request, so its tab and
definition blur decision carry over and its lookup is not counted again. Back
from it returns to the term view as Forward left it, scroll and expansion
included. A new kanji click is what Forward reopens after the next Back. A new
lookup has nothing ahead, and neither does a no-result notice or a failure that
a replayed term request leaves in place of its view.

This intentionally extends the pinned GSM PR #549 restoration: its saved term
view does not retain expansion/scroll, and uses the current kanji tab. Issue #9
requires the prior term view's exact state instead.

![Back restores an expanded Study view](assets/kanji-back.png)

Bundled popups leave backdrop filtering off so opening them keeps the page's
text rendering unchanged (#751). Chromium's colour-changing backdrop filters
turn off LCD subpixel antialiasing elsewhere on the page; on minimum Chrome 128,
blur alone does too. Default's Custom CSS backdrop-filter override still applies.

![Page text with the popup closed, with the original saturation filter, and with no backdrop filter](assets/issue-751-page-text.png)

![Crystal without backdrop filtering, Grey palette](assets/issue-751-crystal-grey.png)

## Dictionary presentation boundary

Imported styles are parsed in a detached browser stylesheet, filtered, and only
then serialized inside a canonical-title `@scope` for that dictionary's glossary
content. Raw archive CSS is never concatenated around a scope boundary. Normal
style rules, CSS nesting, and media/supports/container groups are retained;
global definitions such as imports, fonts, properties, and keyframes are removed.

A rule containing resource functions, custom functions, residual CSS escapes, or
non-generic font selection is omitted. The whole declaration block is checked
because variable-containing shorthands expose empty CSSOM longhands before
substitution. Comment-like text inside strings is not stripped. Five color/size
compatibility variables support Jitendex formatting through color/math wrappers
at each variable use. Typing only the alias declaration is insufficient: a
page's registered `@property` can replace an invalid value with a URL-valued
initial value. Use-site wrappers also retain live theme changes without
re-fetching dictionary styles. Every other custom property belongs to the
dictionary, which can declare and reference it freely: Bee's Ultimate Grammar
Dictionary builds its card, including its disclosure chevrons, from its own
`--bugd-*` tokens. Those names are rewritten under a random prefix, chosen each
time styles are installed, in both declarations and `var()` references. The page
cannot read that prefix through the closed shadow root, so it can neither
inherit a value into one nor register an `@property` for it, and a reference the
dictionary never declares falls back as in a theme without it. Dictionary media
still uses the generation-owned `hd_media` path, not stylesheet URLs.

Structured-content `style` objects are applied as Yomitan's
`_setStructuredContentElementStyle` applies them: each schema key goes to CSSOM
in Yomitan's order, shorthands before the longhands that refine them, numeric
margin longhands become `em`, and CSSOM drops what it cannot parse. There are no
unit, size or colour allowlists. The same resource and custom functions refused
in stylesheets are refused inline, together with CSS escapes and `var()`, which
would read custom properties the page sets on the popup host.

The trusted glossary card sits outside the dictionary scope and establishes
paint containment, so fixed descendants and oversized shadows cannot cover
reader controls. Style installation replaces the previous generation's elements
and remains deferred once per engine generation, not repeated on each lookup.

The real-Chrome fixture retains its ordinary structured formatting after containment:

![Structured dictionary content in its contained glossary card](assets/dictionary-styles.png)

## Settings interface

Settings is one document with native hash links and one visible task section.
The primary rail exposes nine destinations. Dictionaries owns five local,
hash-addressable task views shown as tabs: Dictionaries, Add, Updates, Groups,
and Personal dictionary. Reading shows Reading and Word highlighting the same
way. Backup and restore remains a global destination. Advanced is the
last destination and holds Experimental features: one switch per entry in the
`EXPERIMENTAL_FEATURES` registry in `reader-options.js`, stored as booleans
under `options.experimental` and saved through the same revisioned option
writes. A feature that names a Settings section keeps that section, its rail
link or tab and its picker option hidden while the switch is off; a hash request for
the hidden section resolves to Advanced and is re-resolved when the stored
options arrive or change. Global search leaves the hidden section's settings
out too. The feature's own settings stay where they were, so
turning a switch off preserves them. Word highlighting is a normal Reading
tab, available even while highlighting is off. Theme Store is always available
in Design, and Smaller Anki cards is an optional Anki setting.
The compact picker keeps all fourteen task views available and groups the
Dictionaries and Reading choices.
Global search matches settings across every section, includes the Dictionaries
and Reading hierarchy in matching and result breadcrumbs, opens a result's enclosing
disclosures and focuses its control without changing values or discarding drafts.
The Activation key or button picker stays editable in every lookup mode, and
search finds it by "no key", "hover" or "mouse".
All sections stay mounted, so navigation and browser history preserve reader
and personal-dictionary drafts. Personal source loads on first entering its section.
The rail becomes a compact section chooser in narrow windows. Settings applies
the saved lookup theme to its document and updates it immediately after local or
external option changes; startup pages retain their independent system light/dark
fallback. Inactive sections mirror pending work, errors, and unseen operation
completions next to their links. Visiting a section clears its completion notice,
not its source output or draft. The compact navigation mirrors inactive notices,
and shared options feedback stays near the section heading. Notices from a
tab are labelled and aggregated on its rail destination while the tab row
identifies the active tab. Status setters own these
notices; there are no observers or additional polling loops.

[The Settings UI review](history/settings-ui-review.md) records the layout decisions
behind this section, unedited browser captures of each state and the targeted
timings taken while it was reworked.

The toolbar action opens a compact popup with a global lookup switch and
Settings. The switch uses the worker's revisioned option writes.

Dictionary Details expansion is kept by stable package ID across focus-aware
rerenders and search filtering. Direct enabled/order controls remain visible;
alias, full metadata, exact position, and removal are inside the disclosure.
Bulk actions appear when a selection exists, including selections outside the
current search. Source editing remains lazy, and lookup preferences apply
immediately; custom source still requires Save.

**Remove all imported dictionaries**, under Start over at the end of Dictionaries,
lets pending dictionary edits settle, rereads the inventory and asks once with
the number of ordinary packages, disabled and search-hidden ones included. It
then sends one ordinary `hd_remove` per package in order and names each package
still installed afterwards; it is not one library transaction. The personal
dictionary goes only when **Also erase the personal dictionary source** is
ticked: Settings reads the source revision before asking and saves an empty
source against it with `hd_custom_save`, so a Note or save made after the
confirmation is refused rather than erased. Neither this nor **Reset lookup
counts** changes Anki or retained backups, and both are disabled while linked.

Reading owns local lookup history and definition blur. Design contains appearance
and displayed-content controls; its reset leaves reading behaviour and history
preferences untouched. The preview and advanced CSS use native disclosures.
Recommended sources remain reachable while any are missing, including after a
local ZIP import; the empty Dictionaries view offers both installation and import actions.

Reader options carry a worker-owned monotonic `revision` in the existing
`options` storage value. Legacy values start at revision zero. Settings coalesces
control changes for 150 ms and sends only edited fields with their base revision;
one request is in flight at a time. The background storage queue compare-and-sets
that patch against current options. No-op patches keep their revision, while
dictionary-selector pruning increments it in the same dictionary commit.

Settings keeps committed, in-flight, and pending values separate. Storage events
and replies adopt only higher committed revisions without replacing a draft, and
numeric editing captures its base before a later blur. Conflicts and failed
saves retain the draft for explicit retry or discard; a failed reply triggers a
current-state read before retry is offered. Content scripts use the same
highest-revision rule, including a delayed initial storage read. Options never
trigger a native dictionary reload.

### Pronunciation sources

Audio uses the same global revisioned options and Settings save queue. Fresh
installs receive one enabled reading-TTS source; explicit empty lists are not
repopulated. Stable source IDs preserve ordered enabled/disabled rows and native
control focus. The voice list and source controls initialize only on visiting
Audio. URL templates encode term/expression/reading/language substitutions;
Yomitan JSON discovery retains ordered named candidates. The four source types
come from the pinned GSM PR #549 implementation, without its product caps.

The worker forwards validated audio messages separately from engine requests and
storage writes. Chrome's sender document ID and request ID own cancellation and
playback progress. A synchronous worker token retires stopped or superseded
operations before an offscreen-startup retry can dispatch them. Popup requests
use the enabled persisted sources, not caller-provided URLs. Offscreen lazily
imports the player; audio never acquires the dictionary mutation lock.

The offscreen document declares DOM_SCRAPING, AUDIO_PLAYBACK and CLIPBOARD
(the search page's clipboard monitor) together. Chrome keeps it while its
dictionary-engine purpose remains active, including after audio's 30-second
idle window. URL playback fetches without credentials.
Candidate fallback includes actual decoding/playback failures. Speech waits for
Chrome's asynchronously loaded voice list within the existing playback deadline.
Automatic Japanese uses an available Google Japanese voice, then a Japanese
default or the first Japanese voice; explicit choices remain unchanged. The
picker lists the browser's actual voices with Japanese first. Missing voices are
a visible error. Only natural completion reports success; the Settings Test has
the reference's 15-second deadline. Leaving Audio, editing its tested source, or
closing Settings stops its owned Test.

A failure names the request that failed, the pronunciation list or the
recording, with its HTTP status or network error (#499). A recording Chrome
cannot decode reports the browser's media error and the size and content type
the provider sent. Only a recording that has already failed is read, so an
imprecise MIME type never rejects one that plays. A Yomitan list saved as an
Audio URL fails this way, which is what pasting a provider's list link under
**Add source**'s default type produces; Test then says to choose Yomitan JSON.
A Yomitan JSON source that answers with something other than JSON is told the
reverse. Anki mining reports the same explanation.

Each term result shows Audio when an enabled speech or nonempty URL source is
configured. Loading and playback use the button's icon state, and nothing
appears beside it (#501): a missing recording, a failed source and a cancelled
request all return it to Play, whether autoplay or a click started it.
Settings → Audio → Test explains why a source fails, and the chooser shows each
source's discovery error. Shift-click, right-click or Down opens
the source/name chooser beside that button: below it, or above when only that side
has room, at least 6px inside its popup and shortened to the room there, so a long
list scrolls inside it. The chooser is the popup's own out-of-flow child, placed in
popup pixels with the reader's scale and browser-zoom conversion, so opening it
moves no definition. It follows its button when a pane scrolls or the popup is
placed or resized, and closes when the button is hidden or scrolled away, its owner
retires, or a press lands elsewhere in the reader. Escape closes it before
dismissing the popup. While it is open, a child pane over it closes unless a Note
draft protects it, and definition scans wait. A choice
pins the source descriptor, term, candidate index, name and URL. The offscreen
owner revalidates it against current discovery, including provider reordering
after expiry. Failed choices are forgotten so ordinary playback can fall back.
An ordinary play that ends on a downloadable recording pins that recording the
same way, so `{audio}` attaches the reading the user heard; browser speech is
not pinned and keeps the ordinary source fallback. The content controller
retains the selection for the Anki path.

Optional autoplay is off by default and runs once for the first current result
of a logical lookup/tab. Expansion, presentation echoes, Note refresh and Back
do not replay it. One content owner binds progress to its connected result,
request and popup level. Replacement, source changes, dismissal and navigation
retire playback and discovery; pruning a child preserves a surviving parent's
manual playback. Audio failure stays separate from definitions and Note saves.

The shared offscreen repository uses the pinned GSM cache retention budgets:
256 candidate lists / 2 MiB / five minutes and 64 media URLs / 64 MiB / thirty
minutes. UTF-8 keys count toward byte budgets. Media has one Blob-backed object
URL, retained for warm replay; active leases defer revocation until release if
the cache evicts or expires it. Oversized values still play uncached—these are
retention budgets, not input limits. A twelve-second discovery/fallback deadline
pauses during native playback and resumes if playback fails, without imposing a
recording-duration limit.

![Ordered pronunciation sources](assets/audio-settings.png)

![Popup pronunciation chooser](assets/audio-popup.png)

### Live Design preview

![Appearance controls beside the visual novel popup preview](assets/design-preview.png)

Design moves the existing appearance controls out of Reading, without a second
options store or save queue. Both sections capture the same revision-bound
drafts; their single status/retry region follows the active options section.
Unsaved edits update the preview immediately, independently of the save delay
or a failed save. Other sections do not load or update the preview.

The same-origin iframe and its resize observer are created only on first
visiting Design; Library startup does not create even a blank browsing context.
On a phone the preview starts closed, above the controls, and **Scale to fit**
makes the scene no wider than the window, so the popup shrinks as a real one does.
It contains a visual novel scene with Japanese dialogue and a shadow root using `render/popup.js`, `render/glossary.js`,
and `render/reader.css`; the page uses the production `content.css` highlight.
Four deterministic glossary cards demonstrate all retained column choices,
alongside structured media, frequency, pitch, and kanji content. Selected
installed sources are represented by sample entries, not real lookup results.
The packaged SVG is fetched once and reused as a blob URL; the preview does not
contact the engine, fetch dictionary data, or write personal notes. The same
local backgrounds as first-run practice make popup opacity visible over
game artwork; the dialogue stays below the lookup as popup dimensions change.

An unchanged presentation snapshot does no renderer work. Metadata, summary,
and image-route changes use the production incremental projection; a changed
representative source keeps open Note controls. Kanji/Back retains the selected
tab, disclosure state, scroll, source highlight, and keyboard focus. The shared
image-source and clicked-kanji capability resolvers also serve the real content
script. The latter projects deterministic native or term sample entries and
only rebuilds a clicked-kanji view when its effective source/kind changes.
Fit/Actual transforms the outer stage, whose size follows the configured popup
with room for the sample sentence; resizing does not rebuild the sample.

`reader-options.js` owns AUTO plus the audited 42-palette grouped catalogue (18
dark, 23 light, one high-contrast), strict option validation, and the 33 Design
reset keys. Fresh installs use AUTO and follow the live browser colour scheme;
sparse upgrade profiles and explicit Hachidori choices keep the Hachidori
palette. Other defaults are 560 × 420 px, 85% background opacity,
one column, Automatic toolbar placement, summary off with three snippets and automatic sources, pitch
reading pitch/pitch badges/pitch dictionary names/pitch text and position/source highlighting on, the Contour
reading pitch style, and frequency
names/abbreviation/averages, each dictionary's tags beside the averages, the pitch graph, pitch accent colours and grammar tags off. Reset writes those keys through the existing sparse revision CAS;
Reading preferences, dictionaries, groups, and update policy are untouched.
The default renderer's density comes from `--hd-*` custom properties declared on
`.gsm-hoshidicts-popup` in `render/reader.css` (spacing steps, header, content
and card padding, 32 px control size, 28 px headword with 14 px furigana, 12 px
labels, 16 px / 1.5 definitions), so a theme or custom CSS can override the
scale in one place; multi-column masonry reads its gap from the same grid.
The source-audited bounds are width 280–1,200 px, height 200–900 px, and opacity
0–100%. Viewport clamping never changes the saved dimensions.

The palette catalogue can select either the Settings document or the
extension-owned popup host. Settings loads that same catalogue and derives its
semantic UI colours from the selected palette. The branded Hachidori default
uses tuned blue-charcoal surfaces and quieter borders, supporting text and
lavender controls; the other catalogue themes use the shared derivation.
Popup appearance still sets theme and size/opacity variables only on the shadow
host; content-page html is never themed. A tiny owned constructed stylesheet
colours page ranges from the host's computed primary colour, reading it only on
theme changes (and after the preview's async palette load). It preserves
unrelated adopted sheets and removes only its own sheet on teardown.
Colour/opacity changes do not project results or schedule masonry. Size changes
apply inline geometry before scheduling masonry so cards measure the new width
on their first layout. Existing Note, tabs, and disclosure state remain mounted.
Source highlighting can be toggled on current terms, native kanji, and Back
without a lookup, retaining the exact raw page span rather than engine spelling.

### Custom popup CSS

![Custom CSS editor beside the live popup](assets/custom-popup-css.png)

Design's plain-text CSS editor counts characters and previews unsaved changes
immediately. It uses the same 150 ms sparse options save queue, revision-bound
drafts, save feedback and explicit conflict/retry controls as Reading. Reset
custom CSS clears only `customPopupCss`; Reset Design includes it. No CSS-specific
length limit or trimming is imposed; existing options transport validation still
applies. The browser parses the stylesheet and ignores invalid rules.

The live reader and preview share one small constructed-stylesheet owner. It
adopts the user's sheets last in the popup shadow root, after built-in adopted
sheets and ordinary dictionary styles (including ones loaded later): one per
switched-on user script with CSS, in list order, then Custom CSS
([user scripts](user-scripts.md)). Normal CSS
specificity and `!important` still apply. Shadow DOM supplies the scope without
rewriting selectors or wrapping CSS; use `.gsm-hoshidicts-popup` to target the
popup. The sheet is not added to the page document or the source-highlight layer.
CSS cannot register scripts or actions, but URL-bearing rules can fetch resources.

The empty default creates no stylesheet. Exact-string echoes skip parsing,
attachment and layout; changed CSS replaces the owned sheet's rules and queues
one layout pass, without rerendering cards, closing Notes, changing Back context
or making engine requests. Reset and teardown remove only the owned sheet.
The preview initializes its geometry defaults before the linked stylesheet can
load, so that early load cannot access uninitialized options.

### Exact source highlight ownership

Each live popup owns cached DOM Ranges for its raw source span. Applying the
same candidate again or closing a child does not walk or replace ancestor
ranges. Source-scoped mutation observers rebuild an owner's ranges after
same-text node replacement and retire that owner when its text changes or its
source disconnects. Direct ancestor child-list observations follow moved
sources, including shadow hosts, without watching unrelated page subtrees.
Closing a level or destroying its view disconnects its observers. Page text,
selection, and unrelated named highlights remain untouched.

The CSS Highlight API is preferred. If unavailable, text-node Range fragments
supply exact paint rectangles inside the existing extension shadow host, never
classes on page elements or wrappers around page text. Paint is clipped to the
viewport and ancestor scrollports, excludes hidden/transparent text, and avoids
covering later popup panes or the source pane's toolbar. One shared
fallback animation frame reads geometry before writing paint; scroll, resize,
source layout changes, and existing popup placement callbacks refresh it.
The fallback also subtracts page fixed/sticky headers, dialogs and popovers in
the source's containing trees. Candidate discovery is cached separately from
geometry: owned-shadow layout and non-empty page-text replacement repaint without
rescanning the page. Element/attribute changes, stylesheet edits, empty-boundary
changes and automatic text direction still invalidate membership. Hit-testing
at each intersecting box orders ordinary covers without
sampling every pixel. Cover borders are not clipped to their own scrollport, and
fixed boxes escape intermediate overflow before their browser-reported containing
block. This is a bounded fallback, not a general CSS paint-order implementation:
pointer-transparent covers conservatively suppress their intersection, and complex
shadow-slot clipping or arbitrary positioned page elements are not guaranteed to
match native highlights. The preferred native path keeps browser paint semantics.
Late stylesheet load events refresh the fallback. CSSOM edits have no DOM mutation
event, so while fallback owners exist a 250 ms check snapshots readable page
stylesheet rules, including declarations, imports, disabled/media state and adopted
sheets. It excludes Hachidori's own shadow styles. Unchanged ticks serialize CSS
but do not discover elements, read geometry or paint; changed snapshots refresh on
the next frame. Cross-origin rules remain unreadable, with load events handling
their application. The interval is a bounded fallback delay, not native-highlight
behavior, and stops with the last owner.
Media-query change listeners cover sheet media and nested queries in readable
stylesheets without polling their match state. They are reconciled only during
discovery and released with the fallback. Colour-scheme and reduced-motion
preferences are also observed for opaque cross-origin sheets; arbitrary nested
queries in those unreadable sheets cannot be enumerated.
Fallback layout observation spans each containing Document/ShadowRoot once,
including sibling text and attribute changes: a fixed-size ancestor can hide
position-only movement from ResizeObserver. Owned paint mutations are ignored,
and a burst of layout changes coalesces without rewalking source text. This
broader geometry observation is never installed on the native Highlight path.
Active source/cover/ancestor CSS animations and transitions keep that shared frame
running until motion finishes or pauses. Scoped motion and pointer/focus boundary
events wake it, including paused animations resumed by hover or focus. An initially
ordinary page element is also tracked when its animation keyframes can make it
fixed or sticky; only its currently effective cover position suppresses paint.
Completion/cancellation reconciles membership, including forwards-filled effects,
without rescanning the page every animation frame. Discovery also seeds effects
already in progress with one animation-list query per containing tree. Overlapping
effects retain tracking until the last position-changing effect retires. Finishing
or cancelling paused source motion still schedules geometry, while unchanged
membership keeps the catalogue cached. Other unrelated page animations do not
request paint. Animation queries precede paint writes.
The same 250 ms fallback check discovers programmatic Web Animations, which emit
no CSS DOM start event. It compares relevant effects' target, keyframes, timing,
play state and paused time; unchanged effects do not repaint. Newly relevant
effects wake the shared frame, and direct Animation finish/cancel listeners also
handle paused effects. These listeners and snapshots are owned by the fallback
and released on teardown. Programmatic discovery/seeking has the same bounded
polling delay; native highlights still follow browser paint directly. Zero-rate
effects do not keep the animation frame loop running.
Unchanged owners retain their paint groups. Removing only an owner does not
remeasure survivors or re-observe their resize targets; actual pane pruning still
refreshes paint that may be uncovered. The last owner releases the layer,
observers, listeners, stylesheet timer and pending frame; the native path does not allocate them.

![Exact fallback paint clipped at the source scrollport](assets/source-highlight-fallback.png)

### Toolbar placement

`popupToolbarPosition` stores `auto` (default), `top`, or `bottom` through the
existing options CAS. Settings and the production preview apply it immediately;
committed changes also update every live reader level without reprojecting
results, scheduling masonry, or contacting the engine.

The popup is a fixed flex frame with a clipped, independently scrolling content
area beside the toolbar. Toolbar and Note controls occupy their own rows instead
of overlapping definitions. At reduced Background opacity, the page backdrop
remains visible through those rows without dictionary text bleeding underneath;
text opacity and the user's background setting are unchanged. Oversized toolbar
content and the Note form scroll within their own bounds. Nested popup anchors
and Back restoration follow the content scrollport.

Like Yomitan, a root popup stays at the viewport position where it first
opened (#402). Its placement reuses the source rect captured when that lookup
was first shown, so scrolling the page or any element neither moves nor closes
it, and neither does the source word leaving the viewport or the DOM. Resizing,
popup size, toolbar, page zoom and fullscreen changes re-place and clamp it from
that rect. Escape, an outside click, cursor exit, key release and a new lookup
still close or replace it. Child popups keep following their link text inside
the parent pane.

The shared `resolveToolbarPosition` follows the pinned GSM PR #549 rule:
Automatic places a horizontal toolbar at the bottom of an above-word popup, or
the top of a below-word popup, for roots and nested panes alike. Vertical roots
and a pane being resized retain their edge; new Automatic panes and a change
back to Automatic start at Top. An explicit edge overrides placement, including
after resize or media load.
The final edge is resolved once, avoiding an intermediate Top move before an
Automatic root's actual placement is known.

The toolbar is the popup's whole header: the headword with its furigana and
deinflection, the compact summary and the actions, plus the dictionary tabs
when a group or favourite adds them. An Automatic popup that opens above its
word therefore shows the headword last, next to the word. Readers look for
the headword rather than the toolbar, so Settings names the control
**Headword and toolbar position** and its hint says what Automatic and Top do
(#484). **Top** keeps the headword first in both placements, as Yomitan
shows it.

An unchanged edge never reorders controls. A changed edge keeps the toolbar
and Note form adjacent in DOM and visual order. If a tab, Note field, or glossary
link has focus, only unfocused immediate siblings move around its owner: the
focused subtree is never detached or refocused, preserving continuous keyboard
interaction and draft selection. Only existing popup actions are shown.

## Anki submission

![Confirmed Anki submission in the reader](assets/anki-reader.png)

The built-in Anki button uses the first configured Template. Custom Anki
buttons use the same controller with their selected stable Template ID. Each
action adds, and once there is a note to show it opens Anki instead, at the
duplicates that block adding, the note it just wrote, or a search for the
expression after a write it could not confirm. While cache and live readiness
are unresolved, the button exposes its busy state and an Arrow Clockwise icon.
Clicking it adds a new note regardless of duplicates, overriding Prevent or
Overwrite for that submission only. The reader obtains its media requirements
without a duplicate lookup, and the write sends `allowDuplicate: true` to Anki.
Configuration, dictionary generation and field checks still apply. Late
readiness replies cannot replace an in-progress or confirmed submission.
Otherwise it resolves to Add or the green View in Anki book action.
An action disables itself while it saves or opens Anki. Pressed from the
keyboard, it keeps the popup open and gets focus back once it is enabled
again, unless focus has moved elsewhere, so Enter can then open the note it
added. A mouse press takes no focus back.
Missing Template IDs remain visible as disabled errors and send no Anki
request. A Template whose only problem is that it names no deck, as a new
language profile's Templates do, has the readiness `emptyDeck`: its button
stays visible and enabled with the title "Choose an available deck.", and a
press asks the worker (`hd_open_settings`) to open Settings → Anki in the
sender's window, at `settings.html?profile=<id>#anki` for the profile the popup
acted in. An overlay, whose host opens Settings itself, keeps today's
button.
The content controller preflights each Template's rendered candidates in one
batch per binding pass (the popup renders its first result before the rest, so
those usually arrive in a second batch), applies each reply only to a control
still bound to it, retires
detached actions after live tab/group projection, and creates no Anki controls
or requests while unconfigured. Mining uses the selected projected result,
current frequency units and audio choice, and the raw source span for
sentence/cloze boundaries.

A note field keeps its template's literal text, so a template such as
`{cloze-prefix}{{c1::{cloze-body}}}{cloze-suffix}` still makes a real cloze
deletion. Braces inside marker values, such as a dictionary definition's own
`{{c1::…}}` example, reach Anki as `&#123;` and `&#125;`: they display
unchanged but never form a deletion, so these entries stay addable to a
non-Cloze note type (#398). Dictionary `<style>` CSS is left literal. Editing
such a field later in Anki's editor may turn the entities back into braces.
When Anki still refuses a deletion on a non-Cloze note type, the message says
whether it came from the field's template or from its markers' content.

Status, cached View, preflight, submit, screenshot and browse carry the selected
Template identity. Per-Template configuration digests and status caches prevent
a readiness result from one destination being submitted through another. The
scheduled compact duplicate/maturity snapshot stays scoped to the first
Template; another Template falls through to the ordinary live duplicate lookup
and every submission still performs its final live check. All Templates share
the existing fixed background mutation queue and request-owned media rules.

Anki settings expose the AnkiConnect URL, defaulting to `http://127.0.0.1:8765`.
The worker validates the configured HTTP(S) endpoint and uses it consistently
for discovery, setup, duplicate checks, media, mining and maturity queries.
Endpoint changes invalidate connection and maturity identities. Selecting a
recognised note-type family applies its preset after that model's fields load;
stale replies and subsequent manual mapping edits cannot apply the old preset.

The Anki gateway keeps four FIFO transport lanes per normalized endpoint.
Requests wait outside `fetch`, and their timeout starts only when a lane
dispatches them. The first transport failure retires that endpoint generation:
queued entries are rejected as never dispatched, active siblings are aborted as
already dispatched, and the queue is removed so a later call can reconnect with
a fresh generation. For note mutations this dispatch boundary is authoritative.
A queued `addNote` or `updateNoteFields` rejection is a definitive no-write, so
request-owned screenshot media is released and the reader remains
retryable. Any active or otherwise dispatched mutation failure remains
outcome-uncertain, retains its media for inspection or an explicit retry, and is
never retried automatically.

Fixed background handlers own a separate Anki mutation queue. Submission freshly
validates configuration, fields, dictionary generation and duplicate identity;
it never holds the dictionary storage queue. Native Anki duplicate search selects
same-model overwrite targets inside the configured deck scope. The six field
overwrite modes use authoritative field spellings. A lookup whose sentence is
only the word it matched, such as a word typed alone on the search page, has no
sentence to give a note it updates, so it adds no sentence and none of the
media that would pair with one, as Senren's scene switching pairs each sentence
with its picture and line audio. Fields whose template uses `{sentence}`,
`{sentence-furigana}`, `{sentence-furigana-plain}`, `{cloze-prefix}`,
`{cloze-body}` or `{cloze-suffix}`, and fields made only of `{screenshot}`,
`{gif}` or `{sentence-audio}`, keep the note's value whatever their mode, in the
update and in its pronunciation enrichment; an empty one stays empty. Other
fields follow their modes, and a new note still takes the word for its sentence.
A line that is one word on a page, such as 「はい」, and a selection that is a
whole line count as word-only too. A Netflix cue does not: its own audio and
GIF go with it. A linked browser records no line, and its host does not see the
cue, so there a one-word cue is word-only. Any text around the word, even a lone 。, is a sentence. Yomitan's
search page also takes the typed word for the sentence, and its Append adds that
word to the note's sentences on every update (#655). The initial write sends only
changed fields; preserved values are omitted instead of written back from the
earlier snapshot, including fields restored to that value by a failed media
upload. Pronunciation enrichment compares its complete desired values
against the applied text-only write and the current note.
A lost write acknowledgement is not retried; confirmed note IDs stay successful
even if readback, enrichment, or subsequent reader refresh fails, including
across a settings change. A saved field that differs from the submitted value
(for example one an Anki add-on fills on add) is reported as a warning and does
not skip deferred pronunciation; only a failed readback or a first field Anki
did not save as submitted does, and enrichment still refuses to update a
pronunciation field whose current value changed.

The `{frequencies}` marker writes Yomitan's left-aligned `<ul>` with one `<li>`
per frequency value. It shares the single-dictionary frequency formatter,
including dictionary aliases and HTML escaping.

Only requested glossary variants are exported through the shared structured
renderer into inert HTML. As in Yomitan's default Anki field templates, each
term-bank row becomes its own `li[data-dictionary]`, and every line break in
dictionary text becomes a `<br>` because a note field has none of the popup's
`.gloss-content { white-space: pre-line }`. For the same reason, as Yomitan's
`AnkiTemplateRenderer` does with `structured-content-style.json`, the rich
markers carry that file's class rules inline (`vendor/yomitan/structured-content-style.js`,
unchanged from yomidevs/yomitan@67db60d): table borders, padding and header weight
survive a note type that draws no grid, and the external-link icon is hidden.
The rules come before an element's own dictionary style, so the dictionary's
still wins. Yomitan then drops the classes; Hachidori keeps them, so dictionary
CSS written against them applies on the card as in the popup. Dictionary CSS is
filtered exactly as in the popup, then scoped by selector prefix,
`.yomitan-glossary [data-dictionary=…] selector`, as Yomitan's
`addScopeToCssLegacy` scopes it, because Anki still ships Chromium builds without
`@scope`; a rule whose prefixed selector does not parse is dropped rather than
left unscoped. Images keep Hachidori's sized `<img>` (#325), so the file's
image-box rules have nothing to match. Image filenames
bind to committed generation paths. While Anki → **Smaller Anki cards**
(`options.smallerAnkiCards`, off by default) is on, the rich
glossary markers are compacted instead, following the Compact HTML Cleanup
Anki add-on. The option is part of the checked Anki configuration, so toggling it
between preflight and Add fails with the existing configuration-changed error.
`anki-compact.js` mounts a source-less copy of the export in a hidden, closed
shadow root of the offscreen document, where `getComputedStyle` resolves the
scoped dictionary CSS exactly as the popup does, and builds new inert markup
from it: generated `::before`/`::after` text becomes text, `display: none` and
hidden content is left out, a positive inline margin becomes one space, a
list marker is written only where it differs from HTML's default, style-only
bold, italics, underline and strike-through become tags, newlines become `<br>`
and block-level elements that directly hold content become `<div>`. Stylesheets,
internal classes, `data-hoshidicts-*`, titles and link targets are dropped;
`lang`, `rowspan`/`colspan`, `data-sc-content`, ruby, tables, image sizes and
the outer Yomitan-compatible glossary structure are kept. The
`small.yomitan-glossary-details` Rules/Deinflection footer of the uncompacted
fields is not written, as Yomitan's `{glossary}` has none;
`{part-of-speech}` and `{conjugation}` carry that information (#399). Plain
glossary markers are unchanged. The relay's `ankiFields` API follows the option
too, read on every request, so a card another app fills through it matches a
mined one (#659). Like mining, it sends only the dictionary images its fields
reference.

First-field audio is resolved before the
duplicate check without playback or uploads. Inside the authoritative write
queue, every dictionary image referenced by an applied field and any prepared
first-field pronunciation is checked against Anki's live media inventory.
Missing files require a deterministic generated name and non-empty valid
base64, then are stored and checked again under the exact filename before the
note mutation. Existing files skip retrieval and upload. A failed or later
rejected write retains confirmed deterministic media because another note may
share it; an explicit retry reuses it through the same live inventory check.
Deferred non-first-field pronunciation remains post-write, but its media is
confirmed before its field update. External edits are preserved. AnkiConnect
has no cross-client CAS, so its final read/write interval is not atomic. Browser speech remains available for pronunciation playback; Anki mining uses
configured downloadable audio sources. Sentence-furigana markers use the
GSM fallback when its optional native tokenizer is unavailable.

Single-glossary markers keep the historical current-title sanitizer for
existing templates. They also accept a Display name as a readable identity
that survives dated title updates. Display names use Unicode NFKC, change
whitespace and underscores to hyphens, remove other punctuation, collapse
hyphens and lowercase. A display marker is installed only when it identifies
one dictionary; duplicate glossaries do not create duplicate claims. The
complete legacy title namespace, including suffix variants, retains precedence
over display names, which retain precedence over package IDs. Frequency markers
keep their existing sanitizer. Every mining request also carries the package's
persisted 32-character lowercase hexadecimal ID, exposed as the reserved
`{single-glossary-id--PACKAGE-ID}` marker for empty, colliding or shadowed
display names. `anki-dictionary-markers.js` holds these rules for mining and for
Settings. **Settings → Anki** lists each dictionary with definitions under the
name the library shows, and the dictionary's Details show the same marker with a
Copy button: the Display name's marker when it and all its variants can mean no
other installed dictionary, else the package-ID marker. A title's marker is not
offered, because a dated title changes with every update. Variants join the list
while the typed text asks for one. A frequency dictionary's markers come from
its title alone and are left out where two titles give the same one.

The double hyphen cannot be produced by title/display sanitization. Alias
changes affect the readable marker, while the package-ID marker stays stable.
Neither path edits a saved Anki field template.

### Page screenshot when mining

`{screenshot}` is one viewport picture of the page a note is being made from,
taken at the moment the user adds it. It is the same media path as any other Anki
image, not a second one: nothing is captured during hover, preflight, first-run
discovery or background reading.

The reader takes it. Preflight reports `screenshot: true` when the effective
request mapping contains `{screenshot}` and the Settings switch is on — the
whole mapping, not the subset that preflight would apply, because the
authoritative decision is made again inside the write and may apply a field
this one would have kept. A pinned recognised preset with animation enabled has
already replaced that marker in its request copy, so the reader takes no JPEG;
an encoder failure does not trigger a second screenshot. When a screenshot is
required, the content script hides Hachidori's own overlays: the popup, its
image preview and the fallback highlight paint all live in one host element,
and the document-registered source highlight is suspended beside it — the
highlighter stops publishing for the whole interval, so a lookup that settles
while the picture is being taken cannot paint into it either, and releasing
repaints the exact ranges. It waits two frames
so the change has painted, asks the worker for the picture, and restores
everything whatever the outcome. The host uses `opacity: 0 !important` so even
masonry cards with explicit `visibility: visible` remain concealed; its previous
inline opacity and priority are restored when the last capture finishes.
The picture is taken before any clip export is
prepared, so it is of the moment the user clicked rather than of whatever the page
shows minutes later. Concealment is counted, so one capture cannot
reveal the reader while another still owns it. The worker validates the request against
its sender before every attempt: `tabs.captureVisibleTab` takes the window's
active tab, so the asking tab must still be that tab, and a top-level frame must
still show the page recorded in `sender.tab.url` when the request arrived.
The content script's `sender.url` can retain its original address after
`history.pushState` or `history.replaceState`, as on Netflix; it is only the
fallback when Chrome supplies no tab URL. A route change after the request
still fails the check. The post-capture check also requires the
same window ID: dragging the reading tab to another window can otherwise leave
it active while the original window captures a different tab.
Before and after each attempt, a read-only message addressed to the original
sender's document ID (`hd_anki_document`, answered by `anki-content.js`, which
both browsers inject) must also receive a presence reply. The packaged
startup reader instead resolves that document ID through Chrome's live TAB
extension contexts, which supplies its tab ID and confirms the same document
without content-script messaging. Reloading the
same URL or retaining an old document in the back/forward cache cannot pass as
the document that requested the picture.
Screenshots use JPEG by default. **AVIF screenshots** under **Advanced →
Experimental features** captures uncropped local viewports as PNG, then encodes
one still AVIF in the offscreen document. When AV1 encoding fails it encodes
JPEG at quality 95 from the same pixels. Linked screenshots and video-specific
screenshot paths use JPEG.
Chrome's capture rate limit is honoured with
one wait and retry, and that wait is long enough to switch tabs, so ownership is
checked again after it rather than once at the start. The
reply is the picture's name, not its upload, so the reader shows itself again
once the screenshot is ready. The worker holds that one pending picture and stores
it through the ordinary `storeMediaFile` gateway under its own
`hachidori-screenshot-<uuid>.avif` or `hachidori-screenshot-<uuid>.jpg` name inside the queued write, once the
generation, configuration and duplicate decisions have been made, so duplicate
checks, overwrite policies and existing values are untouched; preflight and an
initial rejection upload nothing. Only that note's own picture is consumed, so a
second Add's newer capture is never taken from it. The worker allocates the request
token before awaiting capture; a superseded capture completion is refused instead
of replacing the newer pending bytes. A picture that the applied
fields turn out not to use — a coalescing field that keeps its existing image — is
released rather than held. The worker also discards that request's pending bytes
after an authoritative duplicate, invalid note or preparation error, even when
the reader has closed before receiving the outcome. A note the final checks or Anki then refuse definitively
— a configuration change, a lost write ownership, a duplicate, or a clip
preparation that fails after the picture was stored — has its stored picture
deleted again, as does a note that goes in without the picture because the store's
own answer was lost; an uncertain note write keeps it, because the note may exist.
A submission the reader abandons before sending it releases the picture it took.

A failed or replaced picture stays marked unavailable on the mining request, so
later pronunciation enrichment cannot restore its image reference in a mixed
`{screenshot}{audio}` field; valid pronunciation audio still enriches the note.
A capture or upload that fails is a warning carried with the note's own outcome:
the marker renders empty — a refused upload also empties the fields that
referenced the picture, so no note points at an image Anki does not have — the
note is still added or updated, and nothing invites a duplicate retry. The Kiku
and Lapis presets map their verified `Picture` field and Senren its `picture`
field to this marker, and a first installation has the switch on, so an
unpinned recognised mining setup gets screenshots without further
configuration. A note type without a picture field maps nothing and captures
nothing, and `{screenshot}` is refused in the first Anki field for the same
reason that a note's identity cannot be a fresh picture
name.

Netflix and other streaming sites may render protected video as black in a
browser screenshot while leaving subtitles and page controls visible. This is
separate from Hachidori's “reading tab moved” error, which occurs before the
capture API runs. Hachidori uses Chrome's normal
[`tabs.captureVisibleTab`](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-captureVisibleTab)
API and cannot guarantee capture of DRM-protected video. A successful capture
response does not tell the extension whether the browser omitted that video.
Hachidori guesses it from black pixels only for a Netflix mining subtitle note
(below), where the fallback is still a picture of that moment; elsewhere a
video can show a black frame.

With **YouTube mining** on, `{screenshot}` for a note from a YouTube caption is
the video's own frame rather than the viewport ([YouTube mining](#youtube-mining)).

With **Netflix mining** on, `{screenshot}` for a note from a Netflix subtitle
(a request with a `netflix` field) is the video's picture alone. The reader
asks Netflix's reader (`HDNetflix.screenshot`) to take it: that hides what
Netflix draws over the video, its subtitles, controls, skip and next-episode
buttons and paused-title overlay, with one stylesheet of Netflix's own class
names that sets `opacity: 0` and `transition: none`, so they are gone before
the reader's two-frame wait rather than fading out during it. It then sends
`hd_anki_screenshot` with a `crop`: where the `<video>`'s picture is, as
fractions of the viewport. Netflix's `<video>` fills its player, so a picture
whose shape is not the player's is drawn whole and centred in it
(`object-fit: contain`) with bars beside it; the crop is that picture, worked
out from the element's box and the video's `videoWidth` and `videoHeight`.
The worker validates the crop, takes the viewport capture as usual and, after
its ownership checks, cuts the crop out of it with `createImageBitmap` and an
`OffscreenCanvas` into a JPEG at quality 0.92, for a linked browser too; a
picture that fills the viewport, such as a 16:9 title full screen on a 16:9
display, is kept as captured rather than encoded again. Hiding is counted like
the reader's concealment and lifted once the picture is taken. Netflix may
rename these classes, which would leave its drawing in the picture.

A cropped picture with no pixel brighter than 16 of 255 in any channel is
taken to be protected video that Chrome left out of the capture, as it can
with graphics acceleration on, and Netflix's own timeline preview JPEG stands
in for it. Any other `{screenshot}` on a top-frame Netflix watch page is the
preview. Previews are lower resolution and can show a nearby moment rather
than the exact video frame; they contain no page UI or subtitle overlay, and
protected playback does not turn them black. This is the preview-image
approach used by Language Reactor, not protected-video readback. See the
[capture investigation](netflix-screenshot-research.md) for the inspected
implementations and their limitations.

The worker invokes `netflix-preview.js` in the exact requesting document's main
world only when a preview is wanted. It uses the current watch player's
`getTrickPlayFrame` and feeds the JPEG into the same pending screenshot,
upload and cleanup lifecycle. Existing active-tab, document, route and window
checks still apply. A missing player or preview is a screenshot warning on the
otherwise successful note: a black picture is never kept, and a note not from
a subtitle never falls back to the viewport. Other pages and the switch-off
path retain their ordinary screenshots. The preview needs no subtitle
timeline, recording grant, replay or additional permission.

Migaku takes its card screenshot with `tabs.captureVisibleTab`. Its Chrome Web Store
package (version 1.30.15.0, inspected for #507) calls `tabs.captureVisibleTab`
for the reading tab's window as PNG and crops the picture to the video;
Hachidori's default screenshot path keeps the whole viewport, and a Netflix
mining note's is cropped to the video in the same way. Migaku's audio clip comes from a
`tabCapture` stream. Both calls receive what Chrome composites for that window,
so in the same browser, graphics settings and frame, Chrome decides for both
whether the picture includes protected video:

- Software-decrypted video is composited into the capture. On Windows, a
  capture request turns off DirectComposition overlays unless the frame holds
  hardware-protected video
  ([`dc_layer_overlay.cc`](https://source.chromium.org/chromium/chromium/src/+/main:components/viz/service/display/dc_layer_overlay.cc),
  [graphics-dev](https://groups.google.com/a/chromium.org/g/graphics-dev/c/R14cLG4dRrY)).
  In headless Chrome for Testing 152 on Linux, with software compositing, a
  Widevine-encrypted MSE stream that the page itself read back from a canvas
  as black appeared in captures made with Hachidori's JPEG call and Migaku's
  PNG call, as the unencrypted stream of the same title did. A Windows
  screenshot of the browser window can still show that video as black: while
  nothing is being captured, Chrome presents protected video in an overlay
  marked display-only
  ([`swap_chain_presenter.cc`](https://source.chromium.org/chromium/chromium/src/+/main:ui/gl/swap_chain_presenter.cc)),
  which the operating system's screen capture cannot read.
- Hardware-protected video, from hardware secure decryption on Windows, stays
  in an overlay while the capture is taken, so the captured frame is black
  where the video plays. When Migaku's screenshot and audio both come back
  blank, it tells the user to turn off Chrome's graphics acceleration and
  restart. Hachidori's capture is the same call, so that setting applies to it
  too. Neither that remedy nor Netflix itself has been tested for Hachidori.

### Netflix mining (experimental)

Settings → Advanced → Experimental features → **Netflix mining**
(`options.experimental.netflixMining`, off by default) gives notes mined from a
Netflix subtitle the line's own audio, a looping GIF of it, and the whole line
as the sentence, gives a note from a watch page a `{screenshot}` of the video
alone or Netflix's preview image (above), and pauses the video while a subtitle
line is hovered. It is
Netflix only, and every part fails closed: a note that cannot get its line is
added with its other fields and a warning.

**Scripts.** While the flag is on, `netflix.js` registers two scripts for
`https://www.netflix.com/*` at `document_start`, top frame only because Netflix
reaches `/watch/<id>` by navigating inside one document: `netflix-page.js` in
the page's main world, before Netflix's own bundle, and `netflix-subtitles.js`,
`netflix-audio.js` and `netflix-content.js` beside the manifest's content
scripts. The worker
applies the flag at startup and on every options change, serialised like the
Google Docs switch; turning it off unregisters both. Chrome adds a registered
script only to pages that load after it is registered, so a Netflix page that
was open when the switch went on has the reader without `netflix-content.js`
(#548). The reader of such a page, in its top frame, asks the worker once with
`hd_netflix_load`, which adds the same scripts to that exact document with
`scripting.executeScript` (the page's script in its main world and the
reader's), and then follows the switch with them. Hover pause and the line
audio start at once, but Netflix read the playing episode's subtitle list
before the page's hooks were there, so that episode's notes say its timing was
not found and to reload the page, which gives it its timing. The reader and the
worker also check the switch themselves, so a page that still has the scripts
records nothing once it is off, though its page hooks stay until the page
reloads.

**Subtitles.** The page script adapts Subadub's two hooks (MIT, see
`distribution/THIRD_PARTY_NOTICES.md`). `JSON.stringify` finds the manifest
request's list of profile names by searching rather than by property name and
adds `webvtt-lssdh-ios8` once, so Netflix lists a WebVTT download for each text
track. Only a call whose own output names a `profiles` list or a known profile
is searched and stringified again; every other call returns the original
output untouched (about 0.5–0.8 µs extra on a small object and 0.05–0.08 ms on a
5,000-node one in Node 22, against 4 ms for searching every value). Only a
non-empty list of strings named `profiles` or holding a known profile counts, a
visited set keeps the search finite on a cyclic value (which the original
`JSON.stringify` rejects with its own `TypeError` first), and any inspection
failure leaves the call exactly as Netflix made it. `JSON.parse` reads a `result` with `movieId`
and `textTracks`, and only on a `/watch/` page, so browse-page previews fetch
nothing. Forced-narrative, "Off", image-based and non-Japanese tracks are
skipped. The page fetches each remaining track's WebVTT download, or its TTML,
IMSC or DFXP download when there is no WebVTT, and posts
`{ kind: "subtitle", movieId, trackId, closedCaptions, format, text }`; a movie
without a usable Japanese track posts `{ kind: "status", subtitles }` with
`image`, `none` or `failed`. Posts are `hachidori-netflix-page` DOM events whose
detail is a JSON string, so nothing but plain data crosses between the worlds.
The page keeps what it posted for the watched movie and the latest manifest's
movie (the next episode Netflix prepares) so a reader that missed them can ask
again with a `resend` command.

`netflix-content.js` checks every post's shape before using it, since any
script on the page can dispatch the same events, and parses the text with
`netflix-subtitles.js`: WebVTT, and TTML through the platform's XML parser with
tick, clock, offset and frame times, `dur`, container offsets, `<br>` and ruby
styles. Both produce `{ startMs, endMs, text }` cues of plain text without
direction marks, tags or ruby readings; nothing is rendered as HTML. It keeps
one timeline per movie. A new `/watch/<id>` drops the previous movie's timeline
and ignores its late posts, while a prepared next episode's timeline is kept.
With Japanese and Japanese [CC] tracks, the first line found in only one of
them chooses that track for the episode.

**The line.** When the root popup opens for page text inside
`.player-timedtext`, the content script records an observation: the movie, the
`<video>`'s time and the text of the hovered subtitle container and of the
hovered line, without ruby readings. It is taken at that moment so a note added
after the line has gone still records it, and resolved when the mining request
is built: the cue must be the only one active within ±500 ms of that time whose
text, compared NFC and without spaces, line breaks or direction marks, contains
the container's text, or else the hovered line's. The request gains
`netflix: { cue: { movieId, startMs, endMs } }`, or
`netflix: { unavailable: reason }` naming why there is no cue (no timing for
the episode, image subtitles, no Japanese track, an unreadable file, no match or
several). For the root lookup, `sentence` and `matchOffset` become the whole
cue, its lines joined without a separator as Japanese subtitles wrap, with the
match at the reader's sentence found inside it; when that sentence is not in the
cue exactly once, the reader's own sentence is kept. Nested lookups inherit the
cue but keep their own sentence.

**Anki.** `{sentence-audio}` renders `[sound:hachidori-sentence-audio-<uuid>.mp3]`
once a recording is held and stored, and is refused in the first field like
`{screenshot}`. For a recognised Kiku or Lapis note type a blank
`SentenceAudio`, and for Senren a blank `sentenceAudio`, receive
`{sentence-audio}` in a Netflix request's copy of the templates only, as the
removed media mining did; saved templates and a filled field are never changed.
The switch is part of the checked configuration, so toggling it between
preflight and Add refuses the stale Add. Preflight adds `sentenceAudio: true`
when a Netflix request's mapping contains the marker; without that key the
reader records nothing.

`{gif}` renders `<img src="hachidori-gif-<uuid>.gif">` when a GIF of the line
is held and stored, and otherwise the screenshot's `<img>`, so off Netflix,
with the switch off, or when the line could not be recorded a `{gif}` field
still gets the viewport picture. A held GIF that Anki refused or that a newer
recording replaced leaves the field empty with a `GIF:` warning instead: the
worker had released the screenshot unstored, because no applied field
referenced it, and the pronunciation re-render must not name it. Because of
that fallback a mapped `{gif}` makes
`ankiCaptureRequirements` require the screenshot as well, and preflight adds
`gif: true` on a Netflix request whose mapping contains the marker. `{gif}` is
refused in the first field and is hidden from the marker picker while Netflix
mining is off, like `{sentence-audio}`; a saved mapping stays valid and renders
as the screenshot. Both markers and the preset note types are left otherwise
unchanged.

**Line audio.** `netflix-content.js` cannot read the switch, so the content
script calls `HDNetflix.setLineAudio` with it on every options change, as it
does `setHoverPause`, and turns it off when the reader stops. While it is on,
`netflix-audio.js` routes the watch page's `<video>` into a Web Audio graph
(`createMediaElementSource`): on to the speakers as before, and as a mono copy
(a `MediaStreamAudioDestinationNode` with one channel) to a
`MediaStreamTrackProcessor` with a 100-block queue, since Chrome 152's default
of 10 dropped half a second of a 600 ms main-thread stall. Web Audio receives
the element's decoded sound, protected playback included where Chrome decrypts
it in software; `captureStream()` refuses EME media outright. An element routed
into a graph plays only through that graph until the page reloads, and Chrome
lets a page start an `AudioContext` only after a click or key press in it, or
once the site has high media engagement. So the video joins the graph only when
the context is running: until then a capture-phase `pointerdown` or `keydown`
listener resumes it, and the same listener restarts a context Chrome suspends
later, with the switch off too, so the video is never left silent. Another
graph that already has the element leaves it alone, and the tab-capture path
below records its lines.

Firefox has no `MediaStreamTrackProcessor`. There, on YouTube only, whose media
is not protected, the copy goes to a mono `ScriptProcessorNode` of 2,048 frames
instead, connected to the destination so that it runs; each block is taken to
end when it reaches the page. Netflix and Crunchyroll leave the video's sound
alone in Firefox.

The copy's blocks fill one `Float32Array` of 30 seconds at the context's rate,
about 5.3 MB at 44.1 kHz, in the page's memory and nowhere else. Only playback
at 1× is kept: a played stretch opens while the element plays at 1× with
enough data, and closes on `pause`, `waiting`, `seeking`, `ended`, a speed
change or a new `/watch/<id>`. Each stretch takes its media clock from the
median of its first 64 blocks' estimates: the element's time when a block
arrives, less the time since it was rendered and the frames before it.
Contiguous blocks are placed by counting samples, because Chrome stamps one 10
ms block in nine about 9 ms late. A stretch starts at the time the video stood
at when it opened, and the block being rendered then is its first, so a line
played on after a pause joins the part heard before it; Chrome 152 can have
rendered up to one 2.9 ms render quantum by the time the `play` event is
handled, which the cut leaves out, and about 2 ms more when it resamples the
video's sound to the context's rate. On a busy page the event is handled
later: in `test/chrome-netflix-mining.mjs`, with the popup open and the page
animating, a 48 kHz line paused partway and played on had a 2–12 ms gap at
the join in Chrome 152 and Edge 154. A stretch ends at the latest media time
seen while it played, or at the time the video stood when it paused or
stalled, so the silence Chrome renders between a pause and its event is not
counted as heard. Turning the switch off cancels the reader, stops the track,
disconnects the copy and frees the buffer.

On Add, `record` cuts the cue ± 250 ms from the buffer once it has the blocks
rendered until then (at most 500 ms). A line heard at 1× is cut at once, with
no seek, replay or recorder frame. When the video stands inside the padded cue
and its start was heard, as when hover pause stops a line partway, the page
plays the line on (`replay` with `playOn`: no seek, and no seek back; it pauses
at the clip's end, keeping the paused state the reader asked for) and the
buffer keeps the rest. Otherwise the page replays the line through the player,
which the viewer now hears, and the clip is cut afterwards. A line not all
heard at 1× in the end is `unheard`. A clip of exact zeros means the video's
sound does not reach Web Audio, as with Netflix in Edge on Windows, where
Migaku's tab capture records it: the line is recorded with tab capture (below),
and so is every later line of the page. Otherwise its MP3 (see **Sentence
audio**, in base64 as extension messages are JSON) goes to the worker as `hd_netflix_line_audio`, which requires the switch and
the top-frame watch document that asked, as `hd_netflix_capture_start` does but
not the active tab, since nothing is captured, and holds it with the same
`sentenceAudio` lifecycle as a recorded one. The reader stays visible: nothing
is captured.

**Recording.** For a `{gif}` field, and for sentence audio while the line audio
is not running or once it has kept a line as exact zeros, the reader records
the line with tab capture, after the screenshot. It adds a hidden recorder frame, `netflix-recorder.html`, to the
Netflix page (outside Netflix's app root) and
sends `hd_netflix_capture_start` with the cue. The worker requires the switch, a
top-frame sender in the active tab at a `https://www.netflix.com/watch/` address
whose exact document still answers `hd_anki_document`, and stops any earlier
recording. The frame connects to the worker on a `hachidori-netflix-recorder`
port, which the worker accepts only from this extension's recorder page framed
in a Netflix watch tab; the manifest exposes that one page to
`https://www.netflix.com/*` only. On the worker's `record` request the frame
asks `chrome.tabCapture.getMediaStreamId({ targetTabId })` for its own tab.
Chrome grants that only on a tab where the user has invoked Hachidori, by its
toolbar button or one of its keyboard shortcuts, and the grant lasts across
Netflix's same-site navigation; without it the answer is
`{ unavailable: "grant" }`. The frame, not the offscreen document, opens the
stream: Chrome lets only a context in the requesting context's process use a
stream ID, and the offscreen document is cross-origin isolated for the threaded
engine, which puts it in another process than the service worker (its
`getUserMedia` fails with "Error starting tab capture"). The frame opens the
stream with `getUserMedia` and reads it with `MediaStreamTrackProcessor`,
placing each `AudioData` block on the wall clock
(`performance.timeOrigin + performance.now()`) by counting samples from the
first block's timestamp, as the removed recorder did. When a `{gif}` field
needs it, the `record` request also sets `gif`, so the frame asks for the
stream's video track too and reads it with a second `MediaStreamTrackProcessor`:
it draws each `VideoFrame` into an `OffscreenCanvas` at most 480 px wide, reads
back its RGBA and closes the frame at once, keeping no more than ten frames a
second by the frames' own timestamps and placing each on the same wall clock.
The GIF is of the video alone: the reader sends the crop a `{screenshot}` of
the line gets (see [Page screenshot when mining](#page-screenshot-when-mining)),
which the frame cuts out of each frame as it does YouTube's, and what Netflix
draws over its video is hidden for the replay. A recording of the sound alone
hides and crops nothing.
When no field maps `{sentence-audio}`, or the line audio records it, the request
sets `audio: false`: the frame still opens the audio track, which mutes the tab
for the replay and tells it when the capture has caught up, but encodes no
sentence audio and the worker holds none. Chrome mutes a captured tab, so the replay is silent,
but its sound reaches the line audio's graph before that mute, so the buffer
keeps the line and the reader cuts its sentence audio from that once the
recording is over. A recording nobody
finishes stops itself a minute after the cue's length, and removing the frame
or closing its port stops it at once.

With Hachidori's overlays concealed, the reader asks the page to replay the
cue. Writing `<video>.currentTime` makes Netflix stop with error M7375, so the
page seeks through Netflix's player API
(`netflix.appContext.state.playerApp.getAPI().videoPlayer`), to 250 ms before
the cue and 2 s earlier again if the seek lands past that, plays at 1×, and
reports `(wall ms, media ms)` pairs every 25 ms until 250 ms after the cue. It
then restores the position, paused state and speed, each step independently;
a replay sent with `keepPaused`, as hover pause sends it, restores a playing
video paused (see **Hover pause**). The replay, the play-on and hover pause
use the watch page's own player session, chosen as `netflix-preview.js`
chooses it: the `watch…` session whose movie is the address's and whose
element is inside `.watch-video`, or the only session when Netflix lists one.
Netflix keeps other sessions beside it, such as the next episode it prepares,
and need not list the watch page's last (#548).
`hd_netflix_capture_finish` has the frame wait up to 500 ms for the last audio,
stop the stream, take the median wall-minus-media offset of the pairs, and cut
the PCM to the cue ± 250 ms. A clip of exact zeros is reported as silent;
otherwise it is encoded as the line's MP3 (see **Sentence audio**) and passed
to the worker on the port. When video was captured, the frame places
the kept frames by the same offset, keeps those inside the cue's own window
(not padded), and encodes a looping GIF of them with the pinned MIT encoder
gifenc (`extension/vendor/gifenc.js`, see `distribution/THIRD_PARTY_NOTICES.md`),
each frame's delay the gap to the next and the loop set to repeat forever. The
frames share one 256-colour palette quantised from all of them: gifenc's
quantiser costs nearly as much for one detailed frame as for the whole line, so
a palette per frame took 7–9 s for a 4 s line of anime-style frames against
about 0.7 s for one. A GIF
it cannot make is simply absent, so `{gif}` falls back to the screenshot. The
GIF is passed to the worker beside the MP3, even when the audio was silent. The
worker holds each like the screenshot:
one pending recording, stored with `storeMediaFile` inside the queued write,
its fields emptied and a warning added when the upload is refused, released
after an authoritative no-write, deleted after a definitively rejected write,
kept after an uncertain one, and discarded by token
(`hd_anki_screenshot_discard`, which releases any kind) when the reader
abandons the submission. A replay that fails cancels the recording with
`hd_netflix_capture_cancel`, and the reader removes the frame whatever happens.

**Sentence audio.** Both the line audio and the recorder frame encode a line
with `sentence-audio.js`: a mono MP3 at 64 kbit/s, about 8 kB a second against
the 16-bit WAV's 96 kB, which `[sound:]` plays in every Anki client (AnkiMobile
plays neither Ogg nor Opus). The encoder is lamejs 1.2.7 (`@breezystack/lamejs`,
Alex Zhukov's JavaScript port of LAME, LGPL-3.0, `extension/vendor/lamejs.js`,
see `distribution/THIRD_PARTY_NOTICES.md`): an ES module with no `eval` or
WebAssembly. It keeps a 44.1 or 48 kHz sound at its rate (MPEG-1 Layer III)
and resamples others. Before encoding, the clip is levelled: one gain brings
its mean (RMS) level to −20 dBFS, louder or quieter, as far as its loudest
sample can go without passing −1 dBFS, so a line sounds the same whatever the
player's volume (which the element applies before the line audio's tap) or the
title's mix. The reader encodes on the page's own thread, where a line of a few
seconds takes hundreds of milliseconds, so the encoder works through it four
frames at a time and hands the thread back to the page whenever 25 ms of work
have run, which keeps the page's tasks under about 50 ms. The reader loads the module by its extension URL
(`import(chrome.runtime.getURL("sentence-audio.js"))`, as `content.js` loads
`overlay-mode.js`) when it first adds a line, so pages that never add one never
load it; the manifest exposes `sentence-audio.js`, `base64.js` and
`vendor/lamejs.js` to `https://www.netflix.com/*` and `https://www.youtube.com/*`
for that, and the recorder frame imports it directly. The worker holds only an
MP3: the base64 must begin with an MPEG frame's sync, eleven set bits.

**Subtitle positioning.** With Netflix mining on, the reader calls
`HDNetflix.setSubtitleDragging(true)`. A left-button drag on the native subtitle
text translates `.player-timedtext` horizontally and vertically, bounded by the
viewport. A session stylesheet keeps the offset through Netflix replacing its
subtitle lines or layers, preserving the player's own transforms. Window capture
listeners keep a drag out of text selection and player click handling. The
translated text remains available to caret lookup and cue observation. Switching
mining off removes the stylesheet; switching back on remembers the offset until
the page reloads.

![Native subtitle text moved in a synthetic Netflix player fixture](assets/netflix-subtitle-drag.png)

**Hover pause.** The video pauses while a subtitle line or the popup is
hovered. `netflix-content.js` cannot read the switch, so the content script
calls `HDNetflix.setHoverPause` with it on every options change and turns it
off when the reader stops; a page that kept the scripts after the switch went
off pauses nothing. On a `/watch/` page, a capture `mousemove` listener
tests the pointer against the bounds of the text in each
`.player-timedtext-text-container`, taken from its text nodes' client rects,
because Netflix's subtitle layer covers the player and may not receive pointer
events. The bounds include the gap between a box's lines; a layer with no line
showing has no text and so no bounds. Entering a line while the `<video>` plays
sends the page a `pause` command, which it carries out through Netflix's player
API like the replay. If that private session cannot be identified, hover pause
uses the watch video's native `pause()`/`play()` methods; replay and seeking still
require the exact Netflix session. Neither pause path writes `currentTime`.
Opening a lookup without a subtitle hover (for example, a selection or keyboard
lookup) starts the same pause. The pause holds while the
pointer stays on the line or the reader's popup is shown (from
`hachidori-popup-shown` to `hachidori-popup-hidden` on `window`, which nested
popups share), and leaving both sends `resume`. A `play` or `seeking` event on
the video outside a replay drops the resume, so the viewer's own play, pause
(which follows a play) or seek wins; a new `/watch/<id>` and the switch going
off also drop it and leave the video as it is. Nothing is paused or resumed
while a line is recorded: the reader sends neither command until the line is
recorded, and the page ignores both while it replays or plays a line on.
Chrome mutes the tab until a tab recorder stops, and a line played on stops at
its end, so the reader sends the replay `keepPaused`, and the page restores a
video that was playing paused. The
reader then holds that pause like its own, whether it paused the video or the
viewer had played it on, and resumes once the line is recorded and the pointer
has left the line and the popup; a leave during the recording takes effect
then. The page's seek back reports itself after its answer and is not taken
for the viewer's; a line played on has no seek back, so the viewer's next seek
is the viewer's.

**Warnings.** Without the capture grant the note is not added: the popup says
to click the toolbar button once on the tab and add again, or to add notes with
the **Add the current popup entry to Anki** shortcut, so the next note gets its
media instead of a note going in without them. No timing (with its reason), a
missing Netflix player or an unfinished replay are each a
warning on the added note, named for the media its fields map: `Sentence
audio:`, `GIF:` or `Sentence audio and GIF:`. A silent recording (a muted video
or protected playback; turning off Chrome's graphics acceleration can help) is a
`Sentence audio:` warning, and a recording that made no GIF a `GIF:` one, while
the field gets the screenshot. When the line audio records the sentence audio
and tab capture the GIF, each medium gets its own reason, and a line that did
not play through at 1× is a `Sentence audio:` warning that says so. A browser
linked to another Hachidori records
nothing: its worker marks a Netflix request's linked preflight replies
`netflixLinked`, and the reader adds a `Netflix mining:` warning instead, since
the host never sees the cue and so cannot say which media are mapped. No DRM
workaround is attempted, and black pictures are not detected.

Netflix's subtitle data, the profile name and the player API are Netflix's
private interfaces and may change without notice; when they do, notes keep their
text and screenshot and say why they have no line audio or GIF. Nothing of
Netflix is stored: timelines and the last 30 seconds of sound live in the
page's memory, a tab recording in the recorder frame's, and only the final MP3
and GIF reach Anki. Routing the video through Web Audio has costs: the picture
can lead the sound by the context's output latency, because Chrome's Web Audio
source tells the media clock of no output delay, which is small on wired output
and can be noticeable over Bluetooth; and the video plays through Hachidori's
graph until the page reloads, even with the switch off. The research behind
this design, and how other tools get line audio, is in
[netflix-audio-research.md](netflix-audio-research.md).

### YouTube mining

**Media formats and source information (#717–#719).** Anki → **Video mining**
configures the media of every site.
`videoAudioFormat` is MP3 (the existing default) or Ogg Opus; `videoAudioBitrate`
is 32–128 kbit/s, default 64. Both heard-line and tab-capture audio use the same
encoder and level normalization. Opus uses native WebCodecs and Mediabunny's Ogg
muxer; MP3 keeps the bundled LAME encoder. MP3 is the choice for AnkiMobile.

`{gif}` retains its name and screenshot fallback, and now writes the selected
`videoImageFormat`: GIF (the existing default), animated WebP or animated AVIF.
`videoImageQuality` (1–100, default 70) controls WebP/AVIF. Sampling stays at
10 fps and at most 480 pixels wide. A dedicated worker encodes WebP frames
with the browser's canvas encoder and writes their WebP animation chunks;
AVIF uses native AV1 encoding and Mediabunny's MP4 sample tables, adding the
AVIF primary image, image-sequence brands, picture handler and repeating edit
list. A browser without the selected encoder reports the failure and keeps
the screenshot. The worker terminates after each animation. Nothing is
downloaded at runtime. The packaged Mediabunny module is pinned and checked
against its matching source distribution by the release packager.

`{miscInfo}` supplies `Video title - Channel name` from YouTube's player data,
or Netflix's title/episode text from its player controls, with parts separated
by ` - `. The hovered subtitle pins that text, so a later video does not change
the note's attribution. This works even when a subtitle timeline is unavailable.
On other pages, or when the site supplies no title, the marker uses
`{document-title}`. Existing mappings are preserved; choose `{miscInfo}` in
the desired Anki field to use it.

Settings → Anki → Video mining → **YouTube mining** (`options.youtubeMining`,
a global option, on by default) gives notes mined from a YouTube caption what
Netflix mining gives a Netflix subtitle: the whole line as the sentence, its own audio for
`{sentence-audio}`, a looping GIF of it for `{gif}`, and the video paused while
a caption is hovered. A caption's `{screenshot}` is the frame the video shows. It is a
separate switch from Netflix mining, which is still experimental, and each
switch gates only its own site.
Every part fails closed as Netflix's does: a note without its line is added
with its other fields and a warning.

**One layer for both sites.** YouTube runs on the code Netflix mining uses, not
a copy. `netflix-page.js` is the page script of both: on `www.youtube.com` it
reads YouTube's captions instead of hooking Netflix's JSON, and its replay,
play-on, pause and resume work through each site's player controls (Netflix's
player API, YouTube's player element's methods). `netflix-content.js` is the
video-site reader: `createVideoSite(window,
site)` takes a description of the site's page events, video IDs, subtitle
formats and statuses, where its `<video>` and subtitle layer are, its recorder
page and its worker requests. The file describes Netflix and makes its reader,
`HDNetflix`, on `www.netflix.com` only; `youtube-content.js` describes YouTube
and makes `HDYouTube`. The cue matching, hover pause, line audio
(`netflix-audio.js`), tab recording (`netflix-capture.js`, which
`youtube-recorder.html` loads with YouTube's port and name), GIF encoding and
the Anki handling are shared. In the worker, `background-video.js` is the
service both sites use for their recorder port and their capture, line-audio
and load requests; `background-netflix.js` and `background-youtube.js` give it
each site's names, targets (`hachidori-netflix`, `hachidori-youtube`) and the
pages it plays on. `site-scripts.js` registers and unregisters a site's scripts
with its switch, for `netflix.js` and `youtube.js`. Netflix's scripts,
messages, requests and replies are as they were.

**Scripts.** While the flag is on, `youtube.js` registers two scripts for
`https://www.youtube.com/*` at `document_start`, top frame only:
`netflix-page.js` in the page's main world, and the video-site layer
(`netflix-subtitles.js`, `netflix-audio.js`, `netflix-content.js`) with
`youtube-content.js` beside the manifest's content scripts. A YouTube page that
was open when the switch went on asks once with `hd_youtube_load`, as Netflix's
does with `hd_netflix_load`; the player loaded its captions before the page
script was there, so a note says to reload until the captions are loaded again
(switching the caption track does that too). The manifest needs no new
permission: `<all_urls>` already covers the page, and only
`youtube-recorder.html` is web-accessible, to `https://www.youtube.com/*`.

**Captions.** YouTube's player loads the caption track it shows as json3 from
`/api/timedtext`, with a proof-of-origin token; the same address without the
token returns an empty file. So Hachidori fetches nothing. On YouTube the page
script wraps `XMLHttpRequest.prototype.open` and, for a request to this origin's
`/api/timedtext` with `fmt=json3`, an 11-character `v` and a language, posts
the response text when it loads with status 200: `{ kind: "subtitle", movieId,
trackId: "shown", closedCaptions: false, format: "json3", language, text }`,
where `language` is the translation's `tlang` or else `lang`. Every other
request is opened exactly as the player asked. The player shows one track at a
time and loads a track again when it is chosen, so a video's latest file is the
one on screen: the reader keeps it as the video's only track, whatever its
language (typed, auto-generated or translated). The page also posts which video
its player (`#movie_player`) plays, `{ kind: "video", movieId }`, from
`getVideoData()` on `yt-navigate-finish`, `yt-player-updated` and the main
video's `loadstart`, `loadedmetadata` and `playing`, and when the reader asks
with a `state` command. That video, not the address, is the watched one: the
miniplayer keeps playing it on other pages of the site. A new video drops the
previous one's timeline. Both sides keep the watched video and the latest
other one, since inline previews load captions too. A live stream posts
`{ kind: "status", subtitles: "live" }` and its captions are not read.

`netflix-subtitles.js` parses json3 (`parseJson3`): each event with `segs`
becomes a cue from `tStartMs` for `dDurationMs`, its text the segments' `utf8`
joined, without direction marks; events that only append a line break
(`aAppend`) are skipped, and the text is never markup. Auto-generated captions
roll up in a window (`wWinId`): a line stays on screen while the next is said.
There a cue ends where the next line of its window starts, which is when its
words were said, so the sentence audio is that line's, and `shownUntilMs` keeps
its own end, which `matchingCues` matches a hovered line against. Netflix's
cues have no `shownUntilMs` and match as before.

**The line.** A caption is text inside `#movie_player
.ytp-caption-window-container`; its line is the `.caption-window` it is in (an
auto-generated window holds two rows, and the row under the pointer is the
hovered text). The observation, matching, the whole-cue sentence and the
request field work as for Netflix, with `youtube: { cue: { movieId, startMs,
endMs } }` or `youtube: { unavailable: reason }` (`no-timeline`, `live`,
`failed`, `no-match`, `ambiguous`). While an ad plays (`#movie_player` has
`ad-showing`), its captions are not observed, the line audio keeps nothing for
any video, hover pause leaves the ad playing and a replay is refused with
`ad`. With **Switch language automatically** on, a lookup in a caption uses the
profile of the caption track's language (docs/languages.md 8.5): YouTube marks
an auto-generated track's caption window with its language but a typed track's
with none, and the page's own `lang` is YouTube's interface language.

**Media.** Line audio, replays, play-on and tab recording are Netflix's, through
YouTube's own player methods (`seekTo`, `playVideo`, `pauseVideo`,
`getCurrentTime`, `getPlaybackRate`, `setPlaybackRate`), which keep its
controls in step. Requests are `hd_youtube_line_audio`,
`hd_youtube_capture_start`, `hd_youtube_capture_finish` and
`hd_youtube_capture_cancel`, checked as Netflix's are, except that the tab
needs only to show a `www.youtube.com` page; the recorder connects on
`hachidori-youtube-recorder`. A YouTube page has more than its player, so a
`{gif}` keeps only the video: the reader sends the place of the `<video>`'s
picture in the viewport as fractions of it, with the viewport's aspect ratio
(YouTube sizes its `<video>` to its picture, so that is the element's box), and the recorder
cuts that part out of each frame, allowing for the bars Chrome adds when it
fits the tab into the capture's size. For a note from a caption (the reader
sends `hd_anki_screenshot` with `videoFrame: true` when the request has a
`youtube` field) on a YouTube page with the switch on, the worker takes
`{screenshot}` from the video itself; a note from other text on the page, such
as a comment, gets the viewport as anywhere else. `youtube-frame.js` runs in
the exact reading document's isolated world, draws the player's current frame
into a canvas at the video's own size and returns it as a JPEG, through the
same pending-screenshot lifecycle as any picture. A player that shows no
picture yet answers `none` and the ordinary viewport screenshot is taken, and
so does a protected video (one with `mediaKeys`, such as a rental), which a
canvas reads back as black; a frame that cannot be read is a screenshot
warning. YouTube's ordinary video is the page's own media, so its pixels can
be read; the picture has no captions or player controls on it.

**Layouts and keys.** The default, theatre and fullscreen layouts and the
miniplayer use the same player, captions and video, so all of them work; the
reader finds a caption under the auto-hidden control bar, its time display and
chapter title included, or the miniplayer's scrim from its own text (see the
pointer-scanning rules above).
YouTube makes the whole document fullscreen, so the popup shows over the video
as on any page. YouTube's own caption overlay stays as it is: Hachidori reads
it and does not hide or move it, and YouTube's own caption drag moves it, so
Netflix's subtitle drag is not added. Hachidori's default popup keybinds use
Alt, and YouTube's shortcuts ignore keys pressed with Alt: on youtube.com, with
a popup open, Alt+P, Alt+V, Alt+B, Alt+F, Alt+↑, Alt+↓, Alt+PageUp, Alt+PageDown,
Alt+Home and Alt+End left the video's time, pause, speed, volume and fullscreen
as they were. Shorts (another player), players embedded in other sites,
`m.youtube.com`, `youtube-nocookie.com`, YouTube Music and live streams are not
supported.

YouTube's caption files, player methods and page markup are YouTube's private
interfaces and may change without notice; when they do, notes keep their text
and screenshot and say why they have no line audio or GIF. Nothing of YouTube
is stored: timelines live in the page's memory and only the MP3, GIF and JPEG
reach Anki.

### Crunchyroll mining (experimental)

Settings → Advanced → Experimental features → **Crunchyroll mining**
(`options.experimental.crunchyrollMining`, off by default, listed after Netflix
mining) gives notes mined from a Crunchyroll subtitle what Netflix mining gives a
Netflix subtitle: the whole line as the sentence, its own audio for
`{sentence-audio}`, a looping animation of it for `{gif}` (in the format Anki →
Video mining selects, AVIF included), and the video paused while a subtitle is
hovered. It gates only its own site, and every part fails closed as Netflix's
does. `{screenshot}` is the ordinary viewport picture.

**Subtitles from a user script.** Crunchyroll rarely offers Japanese
subtitles, so a user script supplies them: the Script Store's **Jimaku
Player**, which loads Japanese subtitles from jimaku.cc and shows them over
the video ([user scripts](user-scripts.md)). Hachidori reads nothing of
Crunchyroll's and requests nothing. A user script that feeds Crunchyroll
mining keeps this contract with the reader:

- It marks the element that holds its subtitles with `data-hachidori-subtitles`
  and each line's box inside it with `data-hachidori-subtitle-line`, and
  anything else it draws over the video (Jimaku Player's button and panel)
  with `data-hachidori-over-video`.
- It posts its subtitle file on `document` as a `hachidori-crunchyroll-page`
  `CustomEvent` whose `detail` is the JSON string `{ kind: "subtitle", movieId,
  trackId, closedCaptions: false, format: "webvtt", text }`: `movieId` the
  `/watch/<id>` of the episode the file is for, and `text` WebVTT in the
  video's own time, with any sync offset of the script's already applied.
  Posting the same `trackId` again replaces that track, so the script posts
  again whenever its timing changes.
- When the reader has no timeline for the episode a lookup is in, it asks once
  with a `hachidori-crunchyroll-command` event whose `detail` is
  `{ "type": "resend", "movieId": … }`, and the script posts its file again
  for that episode. This is how a reader that arrived after the script posted
  (a page open before the switch went on) gets the timing without a reload.

DOM events cross between the user-script world and the content scripts'
world, and their `detail` is a JSON string for the same reason as Netflix's
page events; the reader checks every post's shape, since any script on the page
can dispatch the same events.

**Scripts.** While the flag is on, `crunchyroll.js` registers two scripts for
`https://www.crunchyroll.com/*` at `document_start`, top frame only, through
`site-scripts.js`: `netflix-page.js` in the page's main world, and the
video-site layer (`netflix-subtitles.js`, `netflix-audio.js`,
`netflix-content.js`) with `crunchyroll-content.js`, which describes
Crunchyroll to `createVideoSite` and makes `HDCrunchyroll`. On
`www.crunchyroll.com` the page script reads no subtitles and leaves the page's
JSON alone; it replays, plays on, pauses and resumes the player's `<video>`
(inside `.bitmovinplayer-container`) through the element's own `currentTime`,
`play()`, `pause()` and `playbackRate`, which Crunchyroll's player follows. A
page open when the switch went on asks once with `hd_crunchyroll_load`, as
Netflix's does. `background-crunchyroll.js` is Crunchyroll's instance of the
worker service in `background-video.js`, for watch addresses with or without a
language (`/watch/<id>/…`, `/de/watch/<id>/…`), with the recorder frame on
`hachidori-crunchyroll-recorder`. The manifest needs no new permission:
`crunchyroll-recorder.html` and the MP3 encoder are web-accessible to
`https://www.crunchyroll.com/*` only.

**The line and its media.** A subtitle is text inside
`[data-hachidori-subtitles]`, and its line the `[data-hachidori-subtitle-line]`
it is in. The observation, cue matching, whole-cue sentence and request field
work as for Netflix, with `crunchyroll: { cue: { movieId, startMs, endMs } }`
or `crunchyroll: { unavailable: reason }` (`no-timeline`, `failed`,
`no-match`, `ambiguous`). Line audio, replays and tab recording are Netflix's.
A `{gif}` of the line is of the video alone: while the line replays the reader
hides the user script's subtitles and drawing and everything the player draws
beside its `<video>` (each child of `.bitmovinplayer-container` that is not the
video and does not hold it, which covers its controls, title and own
subtitles), and the recorder crops each frame to the video's picture.
Crunchyroll's video is protected (Widevine), so the graphics-acceleration
caveat of Netflix mining applies to the line audio and the animation.
Hachidori's default popup keybinds use Alt, which Jimaku Player's
single-letter keys ignore.

Crunchyroll's player markup is Crunchyroll's private interface and may change
without notice; the user script's contract is Hachidori's. The older player
that Crunchyroll framed from `static.crunchyroll.com` is not supported. Nothing
of Crunchyroll is stored: the timeline lives in the page's memory and only the
line's audio and animation reach Anki.

## Managed custom dictionary

`custom-dictionary.js` is a context-independent ES module shared by Settings,
the service worker, and both engine runtimes. It parses the first two commas of
each nonblank, non-comment line, preserves ordered duplicates, reports every
malformed line, and implements the inverse escaping rules for definition
newlines and literal backslashes. It also builds a deterministic Yomitan
format-3 ZIP with UTF-8 entries, classic ZIP CRC/offset metadata, and 1,000-row
term-bank chunks. The normal Hoshidicts importer consumes that production ZIP;
there is no separate test-only or in-memory dictionary backend.

The source document is stored separately with a monotonic document revision and
an ordered-entry semantic hash. Settings loads it on first entering Personal
dictionary; its editor stays visible, and three example lines are placeholders
only, never saved entries. A
typing burst defers full-source validation until 150 ms of inactivity; dirty
state updates immediately, and Save cancels the preview and validates the exact
submitted source. Unchanged diagnostics retain their DOM nodes. A stale editor
save is refused, while a popup Note append enters the engine
mutation queue before reading the latest source. A semantic no-op skips
compilation only when the committed fixed-ID package and generation still match
every invariant; otherwise the same source repairs the package. No valid rows
atomically saves the source and removes the generated package.

Compilation stages and strict-loads a fresh generation, then the service worker
compare-and-sets the exact source document and dictionary state in one storage
write. The commit binds the source hash and valid-row count to the fixed package,
which is protected by a non-title-derived ID, canonical title, enabled state,
and first position. Presentation-only conflicts are retried against current
state without merging a stale source revision. A lost reply is accepted only
after an exact source/state-pair readback.

The term, kanji and selected-word miss views share one fixed Note form, opened
with the pencil and constructed only when opened. The pencil is hidden while
**Use the personal dictionary** is off. Its prefill comes from the
currently projected primary result or the selected text, and a successful append refreshes only
the exact still-current request descriptor and page anchor. Dictionary storage
events adopt only newer revisions; editing defers popup invalidation until close
or until that exact refresh consumes it. Saving is the transactional boundary,
so a later best-effort lookup failure cannot make the already-appended row
retryable.

## Sharing between browsers

Sharing makes one install the host for every other Hachidori, on the same
computer and, when the host asks, on the person's other computers. Extensions
cannot listen for connections, so a relay does: one WebSocket listener
(`127.0.0.1:8771` by default) with a `/host` role and a `/link` role, and
both Hachidoris connect out to it. The Hachidori Relay add-on in
[hachidori-anki](https://github.com/bee-san/hachidori-anki) runs the relay
inside Anki. `extension/anki-addon.js` pins its compatible release version
independently of the extension version. Settings → Sharing fetches that
`.ankiaddon` from GitHub and saves it through a blob download, including in
Electron hosts. The Python source and packaging live in the add-on repository.
Chrome keeps the
host's service worker alive while its socket carries traffic; the relay pings
both sides every 20 s.

`extension/sharing-protocol.js` is imported by the service worker and the
Settings and startup pages: the default port, the `/host` and `/link` paths,
`parseLinkAddress` (a host, `host:port` or a ws:// URL, with the `display`
form a person sees), `browserName` (what an install calls itself, from
`navigator.userAgentData`), the table of forwardable requests and the frame
validators. The add-on's [`addon/server.py`](https://github.com/bee-san/hachidori-anki/blob/v0.0.3/addon/server.py) keeps the host, its clients and
the frames between them behind one lock; its `Listener` owns the listening
socket and swaps it between `127.0.0.1` and every interface, because Linux
refuses a wildcard bind beside a loopback listener. Towards the host the relay
sends `listening` (the port), `listen-failed` (another browser already
shares), `network` (the reply to the host's own `network` frame: whether the
network listener is on, the addresses found from the routes to Tailscale's
resolver and the default route, or the bind error), `client-open` (with the
peer address), `client-close` and `client-text`; from the host it takes
`send`, `broadcast`, `close` and `network`. Its rules: a handshake's `Origin`
must start with `chrome-extension://` or, for Firefox, `moz-extension://` (relay 0.0.6
and later), `/host` is accepted from loopback peers
only, a client is refused (503) while no host is connected, and turning the
network off closes the clients that came over it. There is no token. A linked
browser speaks JSON text frames: `hello` (answered with the host's version,
browser name, dictionary count, capabilities and a snapshot of the six shared
keys), `request` carrying an ordinary runtime message, and `pong` to the
relay's `ping`. `linked-anki-v1` advertises the legacy singleton host-owned
Anki transaction. `linked-anki-v2` adds stable Template identity to readiness,
mining, browsing and Template/custom-button settings writes. Current hosts
advertise both so older readers can keep using the first Template; omitting
capabilities remains valid for older dictionary-only hosts. The host passes the
client's validated capability list into request dispatch. For a client without
v2, a legacy flat Anki write updates only the first Template while preserving
its identity and the remaining Templates, and a legacy `customLinks` write
replaces only link buttons while retaining custom Anki buttons. Rich Template
or custom-button writes from that client fail closed. `linked-buttons-v1` adds
More custom buttons: action and script buttons, icons and Anki buttons' marker
substitutions in settings writes, and a `buttonId` beside the Template in
mining requests. A client without it that has v2 saves its custom buttons
without removing the host's action and script buttons or the icons and
substitutions of the buttons it keeps. A host advertising
`linked-preflight-batch-v1` answers a linked popup's `hd_anki_preflight_batch`
as one batch, so a linked popup asks AnkiConnect no more than a local one; a
reading browser sends an older host one `hd_anki_preflight` per result.

`extension/sharing-host.js` owns the host socket, retries with the capture
host's backoff while the worker lives, and keeps a one-minute
`hachidori-sharing-host` alarm only while enabled and disconnected so a worker
Chrome has put to sleep still notices Anki starting. It connects only while
the install has dictionaries, so an empty install never takes the host slot
ahead of the library; the service worker feeds it the count at start and on
every `dictionaryState` change. After `listening` it asks for the network
when that preference is on and keeps the relay's answer (`network.active`,
`network.addresses`) in its status. A forwarded request is dispatched by its
target through `relayEngineRequest`, `handleWorkerRequest`,
`handleUpdatesRequest`, or through the allowlisted linked-Anki dispatcher with
a synthetic sender. Ordinary requests must still appear in the protocol's
forwarding table. A reply goes back verbatim, including its `requestId`, only
while the exact relay socket and client incarnation that sent it remain
current; a reused client ID after reconnect cannot receive an older operation's
reply.
The Anki dispatcher accepts only status, cached View, preflight, submit, browse
and maturity operations, rebuilds the operation-specific request shape, and
never admits an endpoint URL, API key or screenshot-capture operation from the
client. Template-aware operations carry a bounded stable Template ID, which the
host resolves against its own saved configuration. Settings checks have
separate allowlists: discovery may name the prospective note type, while full
setup detection carries only the selected Template ID. The host reads its own
saved mapping, URL and API key for both. Every
`chrome.storage.onChanged` batch touching
`dictionaryState`, `options`, `customDictionarySource`, `dictionaryUpdates`,
`lookupStats`, `wordStatusOverrides` or a `lookupStats:` row is broadcast
whole, so a linked browser can replay it as one write. The host also
broadcasts the Anki duplicate index's word-status signal (its `rowRevision`, or `null` after a Template source
change) as a `word-status` frame, which the relay forwards verbatim like any
broadcast; the index itself is derived state the host never mirrors. A
browser install shares by default; the overlay copy (`OVERLAY_MODE`) does not.

A linked install runs `extension/sharing-client.js`: one WebSocket to the
relay's `/link`, on this computer or another, `hello` on open, requests
matched to replies by id, and the same backoff on close. Linking
(`hd_sharing_client_link`) first turns this install's own hosting off, since
the relay holds one host and a linked install has nothing of its own to share,
probes the address, puts hosting back if nothing answers (which is also what
happens when an install is given its own address), and otherwise stores the
host role off. An empty address means this computer on the port set under
Advanced, which is also what the startup page and Settings → Sharing probe.
`relayEngineRequest`, `handleWorkerRequest`, `handleUpdatesRequest` and
`handleAnkiRequest` forward every message in the `FORWARDED_REQUESTS` table
while linked and return the host's reply (memory replies additionally carry
`memorySource: "host"` for the Settings labels); the storage batches the
host pushes are written with one `chrome.storage.local` `set()` outside
`writeLocalState()`, the only other writer of shared keys. At link time the
install's own six shared values are kept in `sharingLocalState`, the host's
snapshot takes their place under the live keys, and the engine's
`hd_state_read` / `hd_state_cas` / `hd_custom_read` / `hd_custom_cas` are served
from that kept record, so no local generation is judged against the mirror.
The worker notifies an existing offscreen page with the private
`hd_engine_link` message. The page disables its recycler and, once startup
recovery, admitted requests and held backup/download handles have finished,
terminates the local engine worker. The offscreen page stays for audio and
clipboard access. Without Worker, it reloads itself to release the in-document
module. Its initial `hd_engine_config` read waits for sharing restoration and
includes `linked`, so a linked browser never loads dictionary code or probes
OPFS. Unlink resumes the local engine; a link during the OPFS probe cancels
startup. Worker replies from a retired instance cannot reach its replacement.
Before publishing a new linked route, the worker drains Anki operations admitted
under the old role—including a linked submission still exporting or transmitting
client media—and the duplicate-index refresh, then suspends that index. Unlink
drains the same transaction before restoring local routing. Requests arriving
during either transition wait for its result. Update-alarm and duplicate-index
reconciliation clear their alarms while linked, including after a service-worker
restart; saved sharing state is restored before either startup reconciliation
runs. Switching hosts also rejects requests and connection waiters owned by the
retired socket instead of leaving them pending.
Unlinking restores the kept values with `max(kept, mirrored) + 1` revisions and
removes the host's `lookupStats:` rows. The local-only `sharing` key holds
`{ host: { enabled, port, network } | null, client: { address } | null }` and
neither it nor `sharingLocalState` is part of backups. For an overlay client,
activation/scanning, source highlighting and popup geometry are composed from
the kept local options; a popup geometry setting the overlay never changed
keeps the host's value. Its private `sharingOptionsVersion` stores the host
revision and an offset for one increasing live revision; it is also excluded
from backups. Local-only writes commit the live and kept options together,
including while disconnected. Shared writes translate the CAS revision; mixed
writes apply local fields only after the host accepts the shared fields and
the link/local revision still match. A changed link or local edit during that
network wait reports a conflict rather than overwriting it. Unlink remains
available, restores the edited local preferences and clears the version record.
An installer started locally before linking records its selections against
that same kept local library rather than the host mirror.

The startup page's
welcome view probes this computer once and, when a shared Hachidori answers,
offers to use it; that link then advances setup to `complete`. See
[sharing](sharing.md) for use.

A host whose records have language profiles ([languages.md](languages.md)
17.3-17.6, decision record [0009](decisions/0009-older-linked-browsers.md))
speaks to each connection according to that connection.
`createSharingHost` keeps a per-connection record (requests running, whether
it must reconnect, change frames held during its opt-in) and takes its
decisions from `languages` hooks, which `background-sharing.js` supplies
(`HOST_LANGUAGE_HOOKS`) and which return at once for a single-profile host, so
its hello, replies and one `broadcast` stay byte for byte today's. With
profiles the hello adds `language-profiles-v1` and carries the Japanese view;
`hd_language_profiles_opt_in` is answered in one storage-queue turn against
every language the shared records hold (`sharing-languages.js`); change
frames go to each connection with `send`, projected for connections that did
not opt in, as are the replies listed in section 17.3 item 4. A commit that
changes a connection's projection marks it closing: it gets no more change
frames, its record-carrying requests are refused, and the relay `close` goes
out once its running requests have answered. `sharing-client.js` opts in
before storing anything when the hello has the capability and the build has
a registry, discards change frames until the reply, and reports the outcome in
its status; the link's probe opts in the same way, so a new link stores the
opt-in reply's snapshot.

Linked Anki mining keeps `hd_anki_screenshot`/discard local to the reading
browser. Settings discovery, preflight, submit, browse and maturity go to the
host. A popup's preflight batch reaches the host as one `hd_anki_preflight`
per result, sent together, each with its own browser-speech follow-up, so the
sharing protocol is unchanged and an older host keeps answering. The reading browser transfers a request-owned JPEG through the validated
`clientMedia` envelope when the user submits. The host uses its own AnkiConnect
configuration and dictionary generation to validate and write the note. A
confirmed or definitively refused write discards the pending screenshot; an
uncertain write leaves it for inspection and an explicit retry.

Settings → Advanced shows the installed Hachidori version from
`chrome.runtime.getManifest().version`, including in embedded hosts. The debug
report already includes that same manifest version; no setting is stored.

![The installed version at the top of Advanced](assets/issue-752-settings-version.png)

## Storage ownership

| Data | Owner | Storage |
| --- | --- | --- |
| Generated dictionary indexes | engine worker or fallback engine | direct OPFS or IDBFS under `/dicts` |
| Revisioned logical-package inventory, order, presentation, capabilities, source metadata, and global dictionary groups | service worker | `chrome.storage.local` key `dictionaryState` |
| Revisioned custom-dictionary source text and semantic hash | service worker | `chrome.storage.local` key `customDictionarySource` |
| Global managed-update schedule and last completed check time | service worker | `chrome.storage.local` key `dictionaryUpdates` |
| Revisioned words marked as known or ignored for word highlighting | service worker; readers adopt its storage events | `chrome.storage.local` key `wordStatusOverrides` |
| The manifest version for which an out-of-date service worker last reloaded the extension: a worker whose `BUILD_VERSION` (`build-version.js`) differs from `chrome.runtime.getManifest().version` runs the previous release's cached scripts after an unpacked copy was replaced in place, and reloads once per version (#706) | service worker | `chrome.storage.local` key `staleWorkerReload` |
| Newest `automaticBackupDays` automatic complete-state snapshots and lookup-statistics rows | service worker; the engine validates referenced immutable dictionary roots during restore and cleanup | `chrome.storage.local` key `automaticBackups`; dictionary blobs remain in shared OPFS or IDBFS generation roots |
| Sharing configuration: whether this install shares, on which port and whether with other computers, or which host it is linked to | service worker | `chrome.storage.local` key `sharing` |
| A linked install's own shared values, kept while the live keys mirror the host | service worker; the local engine reads and commits it through the worker | `chrome.storage.local` key `sharingLocalState` |
| Hover enablement, activation mode/key, Japanese-only scanning, open/hide delays, cursor-exit hiding, child popup depth, scan/result limits, frequency ordering, dictionary selectors, ordered custom buttons, Anki Templates,  | service worker writes; extension pages read a projected subset | `chrome.storage.local` key `options` |
| Capture tab/document routing identities | service worker; recovered by validating the surviving offscreen host and reader | transient memory only |
| Watched DOM nodes/ranges, cue/DOM observers, and collector epochs | linked content script | transient memory only |
| Debug log: redacted warnings, errors, failed requests and fetches, shown errors and named page actions, newest 5,000 entries within 2 MiB | each extension context appends its own entries (`debug-log.js`); Get debug info reads them | IndexedDB database `hachidori-debug-log` (`events` records, `meta` totals); each context also keeps its newest 200 in memory |
| Search history: each line the search page searched, with its time, source and window, newest `searchHistoryLimit` | `search.html` for its frame, and Settings for the count, a lowered limit and Clear history (`search-history.js`); a `BroadcastChannel` tells the other pages | IndexedDB database `hachidori-search-history` (`lines` records); not in backups ([search history](search-history.md#where-the-lines-are-kept)) |

The debug log is the one store every context writes directly: each context's
entries from one task go in one transaction that also updates the ring's
count and byte totals and deletes the oldest records past either limit, so
concurrent writers keep the totals exact without the service worker's storage
queue. Get debug info asks each live context for its log, which writes what it
still holds, then reads the ring, so the report has earlier sessions as well as
entries a context could not save.

The JSON report's `storage.local` inventories every stored key, while
`configuration` projects every language profile through `reader-options.js`
to include current defaults, migrations, capability masking and effective pack
settings alongside the saved values. It records the active language and each
profile's theme, Custom CSS and userscripts, including disabled packages and
Script Store versions. `themes` includes the bundled catalogue, source revision,
palettes and variants; the extension section includes the complete registered
script descriptors and source, so registration can be compared with the saved
packages. Configuration and storage share one snapshot. Each probe fails
independently. Credentials in records and embedded code assignments are
redacted; personal dictionaries and known/ignored words are summarized in every
language, and lookup rows, Anki-index rows and backup payloads remain omitted.

The engine holds each loaded dictionary's selected resident files in WebAssembly linear memory once, however many kinds it loads as (Emscripten emulates `mmap` by copying), and that memory never shrinks. Direct OPFS workers default to paged entries (`blobs.bin`) through the existing shared page cache; `options.dictionaryEntryStorage` selects `auto` (OPFS paged, IDBFS resident), `paged`, or `resident` independently of import threading and low-memory recycling; changing the policy restarts the idle worker. Existing stored options adopt `auto` without reimporting dictionaries; media (`media.bin`) is read from the file when `hd_media` asks for it. On direct OPFS an import's high-water mark belongs to the terminated `import-worker.js` instance and is returned to the browser; the engine's heap grows only by the new generation's resident files. On IDBFS the import runs inside the engine, so its high-water mark stays for the life of the engine worker. `hd_memory` reports the heap and each loaded package's resident bytes; Settings → Advanced → Memory shows them, and its **Low memory mode** switch (`options.lowMemoryMode`) makes `offscreen.js` recycle the engine worker once idle after a dictionary change and start it with a two-thread pool that imports single-threaded and loads every package paged: small metadata stays resident, hashes follow the aggregate residency policy, and `blobs.bin` is read through the shared page cache (`engine-recycler.js`, `engine-worker-runtime.js`, `hd_engine_config`, `hdw_add_dict`'s `paged` argument). Any worker loads a package paged when it does not fit in the heap mapped. `options.dictionaryIndexStorage` independently selects resident, paged or automatic hashes on threaded OPFS. Automatic uses one 65 MiB resident budget in normal mode while `options.useLessRamByDefault` is on (off by default), and 32 MiB in Low memory mode. Turning the new switch off retains all hashes in normal mode; explicit resident or paged hash choices override it. The plan is selected before loading or validating packages; paged hashes and entries share the existing 32 MiB cache. Changing either preference uses the same idle recycler without changing entry storage or import threading. IDBFS retains resident hashes. [memory.md](memory.md) explains the model, the readout, the mode's costs and the two failure regimes.

The offscreen document deliberately has no direct `chrome.storage` access. It asks the service worker to read or compare-and-set dictionary metadata. Those writes are serialized so a settings-page edit cannot be silently overwritten by a stale engine write. Dictionary-state commits prune removed package IDs from global groups and invalid selectors in the same storage transaction, and every Settings option write is revalidated there so a stale page cannot restore them.

`reader-options.js` supplies one synchronous stored-value view to Settings, the
content reader, and the service worker. New patches reject malformed supported
fields and discard unknown fields; the revision remains worker-owned. Legacy
reads retain numeric coercion and title-only kanji selectors. A legacy flat
Anki configuration is normalized into the first Template, and legacy custom
links become link-type custom buttons. The former flat Anki fields and
`customLinks` remain compatibility projections, including callers that spread a
normalized value and edit its first-Template fields. Sparse stored
options remain sparse: missing defaults or a missing revision do not force a
write. A successful patch that repairs malformed values or removes stored junk
increments the options revision once, as does a repair in a dictionary-state
transaction. Conflicts return a projected current value without repairing it.

The complete UTF-8 JSON `hd_options_write` request and result each have a 1 MiB
transport bound. This explicitly adapts the pinned source's
[`MAX_CONTROL_FRAME_BYTES`](https://github.com/bpwhelan/GameSentenceMiner/blob/524ed0b3b92decae87f65df02df9ef9e512f7674/electron-src/main/features/hoshidicts/control_channel.ts#L17)
to browser reader-options messages; it is not a Chrome platform limit. Request
framing is checked before entering the storage queue. The exact prospective
success result, including its final revision, is checked before writing, so an
oversized response cannot turn a committed save into a reported failure.
Oversized conflict replies also fail without writing. Failure correlation is
scalar and retained only when the error frame fits. Dictionary state, groups,
custom source, archives, and update messages are outside this options-only bound;
canonical dictionary titles have no separate length cap.

`dictionary-group-state.js` shares pure name and membership rules. Settings
projects normalized group names and known fields through `dictionary-groups.js`;
worker commits prune members while preserving other group metadata. The Settings
entrypoint owns imports, package management, and the shared commit queue. Groups
remain in `dictionaryState` so package removal and membership pruning are one
compare-and-set transaction rather than two coordinated writes.

Group names and package aliases share `dictionary-name-drafts.js`: 150-ms
autosave, one outstanding save per draft through the existing dictionary queue,
and the original name as the same-field conflict baseline. Unrelated membership
or presentation edits merge at the current CAS snapshot. An external rename
retains the draft with Retry/Use saved name controls; correcting a local name
validation error resumes autosave without rebasing a conflicting draft. Queued
names advance only through their own committed name, and saves render the
management lists once after draft ownership settles. Focused fields stay mounted.
Group autosave follows E27; applying the same cadence to aliases is an intentional
consistency improvement over the pinned GSM reference's explicit name submits.

![A retained group-name draft after another Settings page renames the group](assets/settings-autosave-conflict.png)

Dictionary arrow, drag and position moves update existing Library rows
immediately. A 150 ms trailing debounce sends the burst's final order through
the same serialized dictionary CAS queue. An in-flight move remains visible
when an earlier storage event or acknowledgement arrives. Each batch advances
its revision only through this page's preceding successful commit; another
Settings page's winning write causes a visible failure and restores its saved
state, including metadata and membership changes. Pending order drafts are
discarded on failure, while deliberate focus, selection and open Details survive
successful moves. The existing unsaved-work warning also covers the debounce
and in-flight dictionary commits when leaving Settings.

## Runtime messages

| Message | Purpose |
| --- | --- |
| `hd_import` | Import one Yomitan ZIP and return an exact report; optionally validate a built-in catalogue source in the same transaction |
| `hd_apply_state` | Apply a package change, then compare-and-set it atomically. An unchanged manifest set uses native order only, retaining failed-package diagnostics and skipping load/warmup; other changes load incrementally when verified, otherwise rebuild. The reply's `loadPath` and `hd_status.lastLoadPath` report `order-only`, `incremental`, or `full`. |
| `hd_lookup` | Run a bounded scan/deinflection lookup. With `firstResults` the reply carries only the head of the same full lookup and `partial: true` when more follow (#811): a reader's new lookup draws that first result, then asks for the whole list, which replaces the view as a replay once the first has painted. A smaller `maxResults` would not do, because the engine orders equally ranked terms differently under a smaller cap |
| `hd_segment` | Split a batch of text chunks into the words a hover would show, for word highlighting (#520): each chunk's spans carry their candidate headwords, a function-word flag, and a known-words alternative split, in UTF-16 offsets. With `options.personalDictionary: false` the split leaves out words only the personal dictionary has, as a hover does. Unqueued; it serializes one engine turn per chunk and, before each later chunk, lets the messages that reached the engine worker meanwhile take theirs, so a hover's `hd_lookup` runs between chunks, and it stays available during imports. A hover still waits for the chunk being segmented: with Jitendex a line takes about 1.5 ms at p95 and a 4 KiB chunk about 115 ms (`benchmark/segmentation.mjs`), so callers send a line or a text node per chunk. The split's lookups leave out glossary text and pitches, which it never reads. The reply's `generation` is read after the last chunk and a dictionary commit can land between chunks, so a caller that expects one generation treats a reply carrying another as stale |
| `hd_anki_maturity` | Read whether the first term's expression has a mature card in the selected duplicate-index scope; independent of engine and mutation queues |
| `hd_anki_word_status` | Read `known`/`learning`/`unknown` for a page's headwords from the first Template's duplicate-index rows held in memory, with their `rowRevision`; never reads storage or contacts Anki, and forwarded to the host while linked |
| `hd_word_status_override` | Set one headword to `known` or `ignored`, or clear it with `null`, in the revisioned `wordStatusOverrides` record (#520), in the storage queue and without a base revision; forwarded to the host while linked |
| `hd_open_external` | Validate and open a user-activated HTTP(S) dictionary link in a browser tab, outside storage and engine queues |
| `hd_status` | Report readiness, loading state, registered-kind count (`dictionaryCount` and `registeredKindCount`), unique `packageCount`, generation, storage backend, threading mode, and whether the worker is the low-memory one (`lowMemory`) and its entry storage policy (`dictionaryEntryStorage`) and whether every package's entries are read from disk (`pagedDictionaries`), requested hash policy (`dictionaryIndexStorage`), the normal-mode RAM default (`useLessRamByDefault`), actual policy (`hashIndexStorage`) and resident hash budget; while the offscreen bridge runs an import, `updating: { id, phase, fallback }` names the replaced package and phase |
| `hd_memory` | Report WASM capacity (`heapBytes`), live/free allocator bytes, combined cache (`pageCacheBytes`) with `entries`/`indexes` activity, requested/actual hash policy, `useLessRamByDefault` and budget, package/kind counts, and each package's hash, other-resident and resident-entry bytes plus actual hash residency; see [memory.md](memory.md) |
| `hd_memory_total` | Answered by the offscreen document itself, outside the engine queue: `performance.measureUserAgentSpecificMemory()` over the document and its workers, with the engine heap (`heapBytes`, from `hd_memory`) counted once rather than once per engine thread; `bytes` is `null` where the API is unavailable; see [memory.md](memory.md) |
| `hd_clipboard_read` | The search page's clipboard monitor (#639): from that page only, the worker relays it to the offscreen document, which returns the clipboard's text, at most its first 1,000 characters after any leading spaces; never forwarded to a linked browser's host |
| `hd_engine_config` | Read `options.lowMemoryMode`, `options.dictionaryEntryStorage`, `options.dictionaryIndexStorage` and `options.useLessRamByDefault` from the engine's own saved state, plus the restored `linked` role, for the offscreen document (its sender only) before it creates the engine worker; the service worker pushes option changes to the document |
| `hd_engine_link` | Private service-worker push to the existing offscreen document: suspend the local engine after admitted work settles while linked, or resume it on Unlink; never creates an offscreen document and is refused from pages |
| `hd_reload` | Reload enabled dictionaries from persisted metadata |
| `hd_remove` | Stage a package's files, commit its removal, then delete the staged copy |
| `hd_state_read` | Read revisioned dictionary state through the service worker |
| `hd_state_cas` | Compare-and-set revisioned dictionary state through the service worker |
| `hd_options_write` | Compare-and-set an edited-field options patch using `baseRevision`; prune invalid dictionary selectors and return the current revisioned options on success or conflict |
| `hd_custom_read` | Read the revisioned custom source and matching dictionary state |
| `hd_custom_cas` | Atomically compare-and-set the source document and bound package state |
| `hd_custom_save` | Parse and save Settings source, compiling or repairing its fixed package when needed |
| `hd_custom_append` | Append one validated popup Note entry to the latest queued source and compile it |
| `hd_lookup_stats_record`, `hd_lookup_stats_read`, `hd_lookup_stats_reset`, `hd_lookup_stats_cleanup` | Record or read one term/reading count in the serialized storage queue; from Settings, start a new empty history generation (refused while linked); after a restore, remove rows outside the current generation |
| `hd_backup_read`, `hd_backup_export`, `hd_backup_prepare`, `hd_backup_restore`, `hd_backup_cancel` | Read the complete manual payload, export it, stage and confirm a complete replacement, or discard staged roots |
| `hd_collection_export` | Write every imported dictionary as one [Yomitan dictionary collection](yomitan-collection.md); lookups run between its engine turns, other changes wait |
| `hd_backup_auto_list`, `hd_backup_auto_get`, `hd_backup_auto_roots`, `hd_backup_auto_prepare`, `hd_backup_auto_cleanup` | List independently valid retained records, fetch one for the engine, protect every retained record's immutable roots, validate one in place for restore, or reconcile deferred generation cleanup |
| `hd_updates_schedule` | Save the one global update interval and reconcile its Chrome alarm |
| `hd_updates_check` | Check the optional `dictionaryIds` array (all managed indexes when omitted) and persist per-package availability without downloading |
| `hd_updates_install` | Recheck and install the requested available managed packages |
| `hd_sharing_status`, `hd_sharing_host_enable`, `hd_sharing_host_disable` | Report the sharing state (connection, dictionaries, the network listener and its addresses, linked browsers), or start and stop this install's connection to Anki's relay with a port and the network preference |
| `hd_sharing_client_probe`, `hd_sharing_client_link`, `hd_sharing_client_unlink` | Ask what shares itself at an address (empty: this computer), link this install to it (turning its own hosting off, keeping its own state aside and mirroring the host's), or unlink and restore |
| `hd_anki_screenshot_discard` | Release the held capture (a screenshot, or a recorded Netflix, YouTube or Crunchyroll line) whose token a reader abandoned; answered locally when linked |
| `hd_netflix_capture_start`, `hd_netflix_capture_finish`, `hd_netflix_capture_cancel` | Experimental Netflix mining: from the asking Netflix player document only, start a tab recording of its cue in the tab's recorder frame, finish it into a held MP3 and GIF for the note's mapped fields, or cancel it; the worker drives the frame over its `hachidori-netflix-recorder` port ([Netflix mining](#netflix-mining-experimental)) |
| `hd_netflix_load` | Experimental Netflix mining, switch on: add the Netflix scripts to the asking top-frame `www.netflix.com` document, which was open before the switch went on and so has the reader without them |
| `hd_youtube_capture_start`, `hd_youtube_capture_finish`, `hd_youtube_capture_cancel`, `hd_youtube_line_audio` | YouTube mining: as the Netflix requests, from the asking top-frame `www.youtube.com` document, with the GIF cropped to the video; the recorder frame connects on `hachidori-youtube-recorder` ([YouTube mining](#youtube-mining)) |
| `hd_youtube_load` | YouTube mining, switch on: add the YouTube scripts to the asking top-frame `www.youtube.com` document, which was open before the switch went on |
| `hd_crunchyroll_capture_start`, `hd_crunchyroll_capture_finish`, `hd_crunchyroll_capture_cancel`, `hd_crunchyroll_line_audio` | Experimental Crunchyroll mining: as the Netflix requests, from the asking top-frame Crunchyroll watch document, with the GIF cropped to the video; the recorder frame connects on `hachidori-crunchyroll-recorder` ([Crunchyroll mining](#crunchyroll-mining-experimental)) |
| `hd_crunchyroll_load` | Experimental Crunchyroll mining, switch on: add the Crunchyroll scripts to the asking top-frame `www.crunchyroll.com` document, which was open before the switch went on |

## Build outputs

`wasm/build.sh` produces three runtime variants from the same bindings:

- `extension/vendor/hoshidicts-threaded.mjs` and `hoshidicts-threaded.wasm` for pthread WasmFS/direct OPFS;
- `extension/vendor/hoshidicts-threaded-idbfs.mjs` and `hoshidicts-threaded-idbfs.wasm` for pthread classic FS/IDBFS;
- `extension/vendor/hoshidicts.mjs` and `hoshidicts.wasm` for single-thread IDBFS.

`HACHIDORI_PTHREADS` and `HACHIDORI_WASMFS` select the CMake variant. `HACHIDORI_WASM_VARIANT=threaded-idbfs` or `fallback` selects the corresponding artifact in the Node smoke test.

## Test boundaries

The zero-dependency Node suite checks imports, custom parsing and deterministic
ZIP compilation, deinflection, normalized kana lookup, media extraction,
malformed input, fallback persistence, thread-bridge transfer behavior,
extension packaging, generated runtime assets, and Anki preparation/commit behavior. Chrome E2E tests exercise
both the threaded direct-OPFS path and the forced compatibility path, including
custom source compilation and restart durability, service-worker idling,
bounded concurrency, and transactional replacement recovery.

The browser benchmark records import-to-first-valid-lookup, steady lookup, full-process restoration, process-tree resources, exact storage manifests, and input/runtime hashes. The cross-engine benchmark adds production-path adapters for Yomitan and JL under one rotating schedule; see [Benchmarks](../benchmark/README.md).

### Deleted Anki note repair

`inspectAnkiNoteIds` recognizes the empty-object placeholder AnkiConnect returns
for a missing `notesInfo` ID and reports the cached row stale, allowing Overwrite
to re-query it and return to Add. Nonempty malformed details remain errors.
For a custom first-field identity without a directly mapped expression,
`browse` cannot repair a word-index row: it checks supplied note IDs with an
exact live `findNotes` query, then opens only the surviving IDs. If none survive,
it returns `opened: false` so the existing reader controller retires View and
rechecks Add. No collection-wide cache clear is required.
