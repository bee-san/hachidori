<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# The Hachidori extension

This folder is the shared extension source and the Manifest V3 package exactly
as Chrome 128 or newer loads it, with no build step. The JavaScript is plain ES
modules and classic scripts, the dictionary engine is committed WebAssembly
under `vendor/`, and everything runs inside the browser. To run it in Chrome
from a checkout, open `chrome://extensions`, turn on **Developer mode**, choose
**Load unpacked** and select this folder. `scripts/package-store.py` zips this
same folder, with the licence files, for the Chrome Web Store. The Firefox
build is this folder too, with the manifest `scripts/firefox_manifest.py`
derives from this one; [docs/firefox.md](../docs/firefox.md) explains it.

[The architecture guide](../docs/architecture.md) explains how the pieces
work together and lists every runtime message and stored key. This page says
where things are.

## Entry points

Drag a lookup popup's bottom-right corner to resize it. The size is shared by
subsequent and nested lookups in that page, including after closing and reopening
the popup. Like the saved Design size, it is a maximum: a popup that fits on
neither side of its word is shortened to the room beside it. Reloading or
navigating the page (or restarting the browser) starts a
new reading session with the saved Design dimensions. Dragging does not change
those saved settings or other tabs.

The popup action row is one non-wrapping keyboard and visual group: a nested
Close or Back control first, then Anki, pronunciation, Mark as known and Ignore
(while word highlighting is on), personal-dictionary edit, and custom buttons
in saved order. A custom button opens a URL template
or mines with a chosen Anki Template; with More custom buttons it may also run
a keybind action on its result, mine with other markers than its Template, or
leave its press to a user script
([custom buttons](../docs/custom-buttons-and-templates.md#more-custom-buttons)). The Default renderer's header shows the
result being read, so its Anki, pronunciation and custom buttons act on the
result whose definitions are at the top. Actions share a 32-pixel height and a
4-pixel gap. An icon-only row takes its natural width, so the compact summary
sits beside the headword; a row with labelled custom buttons shares the line
from a fixed basis and truncates the labels. At narrow popup widths the whole action row scrolls horizontally
instead of wrapping, clipping, or overlapping controls. Browser mode opens link
buttons in a Chrome tab; overlay mode asks its embedding host to open the same
validated URL in the system browser.

`manifest.json` names them.

| File | Runs as | Role |
| --- | --- | --- |
| `background.js`, with the `background-*.js` modules it imports | the service worker | Routes every runtime message and owns everything in `chrome.storage.local`: dictionary metadata, options, the personal dictionary, update schedules, lookup counts, the words marked as known or ignored, automatic-backup metadata, first-run and sharing state. It also owns the alarms, the Anki gateway and the sharing host and client. It holds no engine state, so Chrome may stop it whenever it is idle. `background.js` registers the listeners and runs the start-up; `background-core.js` holds the targets, storage keys, offscreen relay, storage queue and dictionary-state rules, `background-requests.js` the requests the worker answers itself, recommended installs, linked browsers' requests and the Anki gateway, and `background-anki.js`, `background-backup.js`, `background-updates.js`, `background-sharing.js`, `background-netflix.js`, `background-youtube.js` and `background-crunchyroll.js` those features; the last three are the Netflix, YouTube and Crunchyroll instances of `background-video.js`. |
| `content.js`, with the classic scripts listed under `content_scripts` | every frame of a web page, and the startup and search pages, which load it themselves | Scans the Japanese text near the pointer and renders a popup in that frame, bounded by its viewport. `content-scan.js` holds how it reads page text (the caret, scans, sentences, selections and word-highlight runs) and `content-dictionaries.js` how it reads the stored dictionary list and a kanji group's replies; both load just before `content.js` and publish on `globalThis.HDContent`. While the records have profiles, `language-scripts.js` registers `vendor/languages/registry-reader.js` and `language-text.js` beside them from the service worker, and `content.js` imports both into a frame that was open before (docs/languages.md 5). The popup uses a shadow root through `theme-host.js` and the selected renderer (`render/popup.js` for Default), with Anki and pronunciation controls (`anki-content.js`, `audio-content.js`). `content.css` is the only style the page itself receives: the source highlight and the word highlights. |
| `background.html`, `event-page.js` | Firefox's background page (Firefox build only) | Firefox has no extension service workers or offscreen documents. `background.html` runs `background.js` and holds `offscreen.html` in a frame; `event-page.js` keeps the page past Firefox's 30-second idle limit. The Chrome ZIP leaves both out. |
| `offscreen.html`, `offscreen.js` | Chrome’s offscreen document, or the frame in Firefox's background page | Owns the dictionary engine. `engine-worker.js` runs the pthread build with direct OPFS once `opfs-capability-worker.js` has proved the browser can, and imports each archive in a short-lived second instance, `import-worker.js`, so lookups keep working; `engine-worker-idbfs.js` runs the pthread build on IDBFS when the browser has shared memory but no OPFS access handles (Electron), and `engine-worker-local.js` the single-thread build on IDBFS when there is no shared memory, all through `engine-worker-runtime.js`; `engine-service.js` runs in the document only where workers are unavailable. `engine-recycler.js` decides when Low memory mode replaces the worker, and `dictionary-index-storage.js` which hash indexes stay in memory ([docs/memory.md](../docs/memory.md)). Pronunciation, Anki and the first-run installer load here on demand. It also reads the clipboard for the search page's Clipboard monitor. |
| `settings.html`, `settings.js` | the options page | Dictionaries, groups, updates, the personal dictionary, Reading, Design, pronunciation, Anki, keybinds, backup and sharing, and global search. `settings.js` navigates the sections, constructs their controllers and starts the page; the larger sections have their own `*-settings.js` controller or module (see **Pages** below); `design-preview.html` is the live preview inside Design. |
| `startup.html`, `startup.js` | a tab opened once after install | First-run setup: recommended dictionaries, Anki detection, a practice lookup, and the offer to use a Hachidori that another browser on this computer already shares. Overlay mode skips it. |
| `search.html`, `search-shell.js`, `search-frame.html`, `search-bridge.js`, `search.js` | a tab or popup window | The search page (#610): looks up a word typed or pasted into its box through the reader it loads into itself (`reader-page.js`, which the startup page shares), with the results docked under the box. The page itself is `search-frame.html`, which `search.html` holds as a sandboxed frame so that Custom JavaScript runs there too (#644); `search-shell.js` answers the reader's requests for it, and `search-bridge.js` is the frame's end. Its Clipboard monitor (`search-clipboard.js`, #639), whose switch `search.html` lays over the frame's header, searches Japanese text copied anywhere, which the offscreen document reads for it. Beside it, `search.html`'s Anki Template switch (#656) chooses the Template the built-in Anki button uses; `search-templates.js` lists the Templates there and in the frame's invisible copy. It keeps each line it searches in an IndexedDB history that `search.html` opens for the frame (`search-history.js`): Up and Down in the box walk it, and the searched text has Rubi's word and row cursor (`search-lines.js`), with earlier lines past its top row ([search history](../docs/search-history.md)). `search-window.js` opens it for the browser shortcuts and the toolbar's Search, bringing an open one forward, and opens the popup window at the size Settings sets. |
| `toolbar.html`, `toolbar.js` | the toolbar button's popup | Turns lookups on and off, shows the sharing state and opens Settings and the search page. With two or more profiles a rule may pick, it names the one the tab's site is read with and offers the others for that site (docs/profiles.md 10). |

`overlay-mode.js`, its `browser-api.js` dependency, `render/reader.css` and
`icons.css` and bundled `vendor/themes/` assets are the files web pages may fetch
(`web_accessible_resources`). The popup and its Anki controls load the two
stylesheets; overlay hosts use the shared mode contract.

## Modules by feature

Files share a prefix with the feature they belong to. A rule that more than
one context needs lives in a module with no Chrome dependency, so Settings,
the service worker and both engine runtimes run the same code.

Reading's frequency dictionary choice and **Auto** direction button use declared
rank/occurrence metadata first. For dictionaries without it, `frequency-direction.js`
compares common and less-common Japanese words through the engine; inconclusive
samples read the dictionary as ranks, lowest numbers first, as everything else
that interprets a missing mode does. Sampling runs only for these Settings actions,
and a newer choice cancels its result. Explicit ascending/descending choices stay fixed.
On import, `frequency-mode.js` reads a list that declares `occurrence-based` and
stores it as `rank-based` when its values are ranks (#684).

- **Dictionaries and stored state.** `reader-options.js` is the one stored
  options view every context reads, and the profile layer of
  [Languages and profiles](../docs/languages.md) (projections, the one
  options writer, capability masking); `profile-state.js` converts records
  between the single-profile shape and records with profiles and builds the
  Japanese view, for the service worker and the engine. `dictionary-group-state.js` and
  `dictionary-groups.js` hold the group rules and their Settings controls,
  `dictionary-name-drafts.js` the autosaved names, `dictionary-progress.js`
  the import progress. `managed-dictionary-source.js` and
  `recommended-dictionaries.js` define the trusted update sources and the
  starter set; `custom-dictionary.js` the personal dictionary's source format
  and archive; `setup-state.js` the first-run stages and initial selections;
  `setup-installer.js` the offscreen recommended installer, observed from startup
  and Settings by `recommended-install-client.js`. `json-value.js` and `response-limits.js`
  are the comparison and size rules the transaction boundaries share.
  `error-text.js` turns a caught error into the text of a log line, status or
  reply, in the variants the module contexts use.
- **Lookup statistics.** `lookup-stats-identity.js`, a classic script so the
  content script can use it, and `lookup-stats.js`.
- **Sentences.** `sentence.js` is Yomitan's sentence extraction: the content
  script cuts the text around a match at terminators, matching quotes and line
  breaks before it becomes the Anki sentence, the Note prefill and the `%s`
  of a custom link.
- **Anki.** `anki.js` is the AnkiConnect gateway and `anki-setup.js`
  recognises an existing mining setup. `anki-dictionary-markers.js` names one
  dictionary in a marker, for mining and Settings. `anki-templates.js`, `anki-values.js`,
  `anki-glossary.js`, `anki-pitch.js`, `anki-resources.js` and `anki-audio.js` build the note
  fields and media; the rich glossary fields carry Yomitan's structured-content
  class rules inline. While Anki → Smaller Anki cards is on,
  `anki-compact.js` rewrites the rich glossary fields as compact HTML.
  Stored Anki Templates group each destination, note type,
  field mapping and duplicate policy; the first powers the built-in action and
  custom Anki buttons select the others by stable ID. Settings edits every
  field mapping through an accessible marker combobox while retaining the
  mapping string exactly. `anki-duplicates.js` runs Anki's add checks and
  names the cloze rule behind a refusal AnkiConnect reports only as an
  unknown reason; it and `anki-enrichment.js` handle a
  note that already exists; `anki-digest.js` hashes media.
  `anki-client-media.js` validates final screenshot and browser-speech
  media crossing a linked-browser boundary. `anki-mining.js` and
  `anki-worker.js` are the mining service in the
  service worker. `anki-index.js` and `anki-index-cache.js` provide the shared
  scoped duplicate and maturity index, including cache-only View readiness,
  click-time live ID repair and page-wide word status. `anki-offscreen.js` launches
  `anki-index-worker.js` for complete refreshes without moving note fields
  through the service worker. Normal note-type-scope mining uses one native
  duplicate request and one Add with attached screenshot/audio; required
  glossary images use one preceding upload batch. See
  [Anki mining requests](../docs/anki-mining-requests.md) for the scope,
  failure behavior and benchmark.
- **Pronunciation.** `audio-sources.js`, `audio-repository.js`,
  `audio-cache.js` and `audio-player.js` fetch, keep and play audio in the
  offscreen document (`audio-offscreen.js`); `speech.js` wraps the browser's
  text-to-speech.
- **Backup.** `backup-archive.js` is the manual ZIP format, `backup-state.js`
  the shared snapshot rules (with version 4's `profiles`, docs/languages.md
  17.2), `backup-automatic.js` the two-record daily
  retention, cadence and age rules, `backup-downloads.js` the pending downloads,
  and `backup-settings.js` the manual and automatic restore controls.
  `yomitan-collection.js` and `yomitan-collection-export.js` read and write
  [Yomitan's dictionary collection file](../docs/yomitan-collection.md).
  `japanese-view.js` builds the Japanese view of records with profiles
  (17.1), which backups, older linked browsers and the relay's dictionary
  download read; `language-names.js` names languages in their messages, also
  ones this build has no pack for.
- **Sharing.** `sharing-protocol.js` is the wire contract both sides import;
  `sharing-host.js` and `sharing-client.js` are the two roles in the service
  worker; `sharing-languages.js` holds what a host with language profiles
  sends each linked browser (17.3-17.6); `sharing-settings.js` is the Settings
  section. `linked-import.js`
  sends a dictionary archive to a host in chunks and, on the host, holds the
  upload until it imports it ([docs/sharing.md](../docs/sharing.md#imports-from-linked-browsers)). `anki-addon.js` pins
  and downloads the compatible `.ankiaddon` release from
  [hachidori-anki](https://github.com/bee-san/hachidori-anki), which owns the
  Python relay, its tests, and packaging.
- **Google Docs.** `google-docs.js` registers `google-docs-flag.js` from the
  service worker while Reading → Scanning → Look up words in Google Docs is on
  (the default): a `document_start`
  main-world script on `docs.google.com` that asks Docs to draw its SVG
  annotation layer, which `content.js` then scans through an SVG `<text>`
  imposter.
- **Netflix mining.** While the experimental flag is on, `netflix.js`
  registers `netflix-page.js` (main world: the subtitle hooks adapted from
  Subadub, and the line replay, pause and resume through Netflix's player) and
  `netflix-subtitles.js`, `netflix-audio.js` and `netflix-content.js`
  (WebVTT/TTML cue timelines, the last 30 seconds of the video's sound, the
  hovered line's cue, and pausing while a line is hovered) on
  `www.netflix.com`; `background-netflix.js` adds the same scripts to a
  Netflix page that was open before the switch went on, when its reader asks.
  Drag the subtitle text with the left mouse button to move the native subtitle
  box. New lines keep that offset until the page reloads; turning Netflix mining
  off restores Netflix's position. Word lookups still work on the moved text.
  `{sentence-audio}` attaches the line's MP3, cut from what
  `netflix-audio.js` kept and encoded by `sentence-audio.js` with the vendored
  `vendor/lamejs.js`. `netflix-recorder.html`
  (`netflix-recorder.js`, `netflix-capture.js`) is the hidden frame that
  records the replayed line inside the Netflix tab for `{gif}`, a looping GIF
  of the line (`netflix-gif.js`, encoded with the vendored `vendor/gifenc.js`),
  or the page screenshot where there is none, and for `{sentence-audio}` while
  the video's sound does not yet go through Hachidori. A subtitle note's
  `{screenshot}` and `{gif}` are of the video alone: `netflix-content.js`
  hides what Netflix draws over its video while they are taken and sends where
  the video's picture is, which `background-anki.js` cuts out of the
  screenshot and the recorder frame out of each GIF frame. Where that
  screenshot comes out black, and for any other `{screenshot}` on a watch
  page, `background-anki.js` reads the player's timeline JPEG on demand with
  `netflix-preview.js` in the page's main world: lower resolution and
  approximate timing, but no screen capture. Missing previews leave a warning
  on the saved note. See the
  [capture research](../docs/netflix-screenshot-research.md).
- **YouTube mining.** The same features on `www.youtube.com` behind their own
  switch, Anki → Video mining → YouTube mining (on by default), on the same
  code: `netflix-content.js` is the
  video-site reader both sites use (`createVideoSite`), and
  `youtube-content.js` describes YouTube's player and captions to it.
  `youtube.js` registers `netflix-page.js`, the page script both sites share
  (main world: on YouTube it posts the json3 caption files YouTube's player
  loads and which video the player plays, and replays, pauses and resumes
  through YouTube's player), and the reader's scripts, through
  `site-scripts.js` as `netflix.js` does; `background-youtube.js` is
  YouTube's instance of the worker service in `background-video.js`, and
  `youtube-recorder.html` (`youtube-recorder.js`) the recorder frame, which
  crops a `{gif}` to the video. `youtube-frame.js` is what the worker runs in
  the page for a caption note's `{screenshot}`: the video's own frame.
- **Crunchyroll mining.** The same features on `www.crunchyroll.com` behind
  their own experimental switch, for subtitles a user script shows and posts
  (the Script Store's Jimaku Player). `crunchyroll-content.js` describes
  Crunchyroll's player and the user script's marked subtitles to the
  video-site reader; `crunchyroll.js` registers it and `netflix-page.js`,
  which on Crunchyroll replays, pauses and resumes the player's `<video>`
  itself; `background-crunchyroll.js` is Crunchyroll's instance of the worker
  service, and `crunchyroll-recorder.html` (`crunchyroll-recorder.js`) the
  recorder frame, which crops a `{gif}` to the video.
- **Word highlighting.** While Reading → Word highlighting is on,
  `word-highlights.js`, a content script beside `content.js`, marks a page's
  Japanese words by their Anki status: it segments the text near the viewport
  with `hd_segment`, reads the statuses with `hd_anki_word_status` and paints
  them with the CSS Custom Highlight API, in the line styles `content.css`
  gives each status. It also adds the popup's Mark as known and Ignore, which
  write the worker's `wordStatusOverrides` through `hd_word_status_override`;
  `word-status-overrides.js` is that record's shape for every context.
- **Pages.** `settings-search.js` and `settings-dom.js` serve Settings;
  `settings-theme.js` is the classic script in the `<head>` of Settings and
  the search page that applies the saved theme before the first paint, ahead
  of the page's module;
  `library-settings.js` (Dictionaries → Dictionaries: the rows, their order,
  selection and bulk actions, the revision-checked commit queue and removal),
  `import-settings.js` (Add dictionaries and the recommended installer, with
  `dictionary-import-attempts.js` deciding when an import waits for the engine
  and when it is retried),
  `update-settings.js` (Updates), `custom-dictionary-settings.js` (Personal
  dictionary), `lookup-stats-settings.js` (Reading's lookup counts and
  definition blur) and `option-settings.js` (the other option controls and
  their autosave) are the page's own modules: they import from `settings.js`
  and from each other, and assign a binding only in the module that declares
  it; `experimental-settings.js` renders the Advanced → Experimental features
  switches from the registry in `reader-options.js`; `profile-settings.js`
  Advanced → Languages, the tab Multiple languages reveals (Settings shows,
  **Use for lookups**, automatic switching, adding, removing and erasing
  languages) and the sidebar's
  language link, `profile-rules-settings.js` its Language rules card, and `language-settings.js` the settings a language pack
  defines, in cards after it (docs/languages.md 5.3, 7.5, 16.3-16.5);
  `profile-list-settings.js` Settings → Profiles, which Experimental features →
  Profiles reveals: the named profiles with their default choice, Copy and
  Remove, and the same rules card as Switch profiles automatically
  (docs/profiles.md);
  `memory-settings.js` the Advanced → Memory readout and each Dictionaries
  row's *In memory* line;
  `debug-info.js` the Advanced → Troubleshooting *Get debug info* JSON report,
  with credentials redacted and reader content reduced to counts, and
  `debug-log.js` the debug log every extension context writes to one
  IndexedDB ring: redacted warnings, errors and failed requests, the errors a
  page shows (with *Copy error details* beside them) and the page actions
  before them, whose IndexedDB request and transaction promises the search
  history (`search-history.js`) shares;
  `activation-settings.js` the Reading → Activation key or button picker and
  its *Press to set* recorder; `word-highlight-note-types.js` Word
  highlighting's Other note types, read from Anki through Settings' discovery;
  `keybind-settings.js`, `custom-button-settings.js` and `external-links.js`
  the keybinds and custom buttons in the popup; `local-file-access.js` the
  notice about Chrome's *Allow access to file URLs* permission;
  `startup-practice.js` the practice step. `visual-novel.js` and
  `visual-novel.css` draw the background scenes behind the startup page and
  the Design preview from the images in `assets/` (see
  `assets/ATTRIBUTION.md`); `design-preview.js` renders the preview from
  `sample-meal.svg` and local sample data.
- **Theme Store.** `theme-store.js` renders the Design carousel,
  shows only the Design settings the selected theme declares in
  `vendor/themes/index.json` and lists its colour variants under Colours.
  `theme-host.js` selects Default or a bundled Nazeka, Plain, JL, Bee or Crystal view before constructing
  content and applies only its CSS. See the [renderer contract](../docs/themes/README.md).
  `language-text.js` applies a language pack's display transforms to the text
  a popup shows (docs/languages.md 10.4).
- **Renderer.** `render/` is the Default popup renderer ported from GameSentenceMiner,
  which adapts Hoshi Reader and Yomitan; `render/ATTRIBUTION.md` records what
  came from where.
- **User scripts.** `user-script-settings.js` is Settings → Advanced → User
  scripts, the user's packages of JavaScript and CSS
  ([user scripts](../docs/user-scripts.md)); its editor's first opening loads
  `code-editor.js`, the CodeMirror editor that takes the place of its
  textareas. `custom-javascript.js` registers
  each switched-on package's JavaScript as a user script, with
  `custom-javascript-bridge.js` ahead of it in the same world: the bridge
  attaches the popup's closed root when the reader asks and returns it to the
  packages through `host.shadowRoot` ([architecture](../docs/architecture.md)).
  The search page runs the same code in its sandboxed frame, where the reader
  gives the popup an open root, and an overlay host runs it in each page's own
  world (`runPageUserScripts`), where the root is open too. Their CSS joins
  Custom CSS in the popup.
  `script-store.js` is the Script Store under the user's scripts in the same
  section: it reads `bee-san/hachidori-scripts`' catalogue when asked, shows a
  package's code read-only with `code-editor.js`, and installs and updates
  packages in the list above it, whose rows offer its updates too.
- **Overlay mode.** `overlay-mode.js` is the one switch a host such as the
  GameSentenceMiner overlay flips in its copy. It also defines the shared
  host-capability policy used by Settings, the toolbar, the reader and the
  service worker; see
  [overlay mode](../docs/overlay-mode.md).
- **Vendored code.** `vendor/hoshidicts-threaded.{mjs,wasm}`,
  `vendor/hoshidicts-threaded-idbfs.{mjs,wasm}` and
  `vendor/hoshidicts.{mjs,wasm}` are the three builds of the hoshidicts engine
  from `wasm/build.sh`, and `vendor/zip.js` the pinned zip.js runtime.
  `vendor/languages/` is the language packs of `third_party/hoshidicts` with
  `registry.js` and `registry-reader.js`, written by
  `scripts/sync-languages.mjs` after each submodule bump.
  `vendor/gifenc.js` is the pinned gifenc runtime (the Netflix and YouTube
  mining GIF encoder), its source and checksum in `scripts/store-sources.json`,
  and `vendor/lamejs.js` the pinned lamejs runtime (their MP3 encoder for
  sentence audio), recorded there with the source it was built from.
  `vendor/codemirror/codemirror.js` is CodeMirror, which
  `scripts/codemirror/build.mjs` bundles from the npm releases its lockfile
  pins (the User scripts editor), with their licences in `LICENSE` beside it.
  `vendor/yomitan/structured-content-style.js` is Yomitan's
  `structured-content-style.json` as an ES module, its revision and checksum
  in `vendor/yomitan/source.json`. `vendor/yomitan/language/` holds Yomitan's
  romaji converter (`ja/japanese-wanakana.js`) and the files it imports, at the
  same revision, unchanged, for the search page's romaji input.
  `vendor/kanjidic/kanji-readings.json` is
  KANJIDIC2's kanji readings for the furigana split (CC BY-SA 4.0), which
  `scripts/kanji-readings.mjs` regenerates from the archive pinned in
  `vendor/kanjidic/source.json`. `vendor/kanwa/kanwa-readings.json` is the
  character readings KANJIDIC2 lacks and the compound readings of Jitendex's
  kanwa data, which the split falls back on (CC BY-SA 4.0);
  `scripts/kanwa-readings.mjs` regenerates it from the jitendex-data commit
  pinned in `vendor/kanwa/source.json`. They are
  committed build output: update them with their source change and otherwise
  leave them alone.
- `icons/` holds the extension's icons.

## Conventions

- Every script, stylesheet and page starts with an
  `SPDX-License-Identifier: GPL-3.0-or-later` line; the files under `render/`
  also keep their upstream copyright lines.
- A rule the content script needs as well as the module contexts lives in a
  classic script that publishes one `globalThis.HD…` object
  (`HDReaderOptions`, `HDLookupStats`, `HDDictionaryGroups`, …); modules
  import such a file for its side effect.
- Runtime messages are objects with a `target` and an `hd_*` `type`, and
  they carry explicit ids, revisions or generations so a stale reply fails
  closed. Stored values are revisioned and written only by the service
  worker; a page edits them by compare-and-set. The offscreen document never
  touches `chrome.storage` itself.
- `message-types.js` lists every `hd_*` type the code spells out; a reply
  named at run time after its request (`hd_lookup_result`) is not listed.
  Call sites still write the names themselves;
  `test/message-types.test.mjs` fails when code names a type the list lacks,
  or the list keeps one nothing uses.
- Nothing here is generated except `vendor/`. There is no bundler,
  transpiler or minifier: what is committed is what ships.

## Checking a change

```sh
node test/make-fixture.mjs      # writes the dictionary fixtures once
node test/extension-smoke.mjs   # this folder's JavaScript against the real engine, in Node
node test/chrome-e2e.mjs        # this folder loaded unpacked into a real Chrome
```

[The test guide](../test/README.md) says what each suite proves and how to
install the browser and jsdom they need; the validation list in
[AGENTS.md](../AGENTS.md) says which checks each kind of change requires.
Sharing changes have their own suites, listed in [sharing](../docs/sharing.md).

## More

- [Privacy](../docs/privacy.md): what leaves the browser, and when.
- [Sharing](../docs/sharing.md), [overlay mode](../docs/overlay-mode.md),
  [the backup format](../docs/backup-format.md),
  [update schedules](../docs/update-schedules.md) and
  [lookup statistics](../docs/lookup-statistics.md) describe those features.
- [Building a source archive](../docs/source-build.md) covers `wasm/` and
  the `third_party/hoshidicts` submodule behind `vendor/`.
