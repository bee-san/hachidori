<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Sharing

Sharing lets one Hachidori serve all your browsers: the other browsers on this
computer, and the browsers on your other computers when you want that too. The
browser install that holds your dictionaries is the **host**; another install
**links** to it and uses the host's dictionaries, personal entries, lookup
counts and settings instead of its own. Dictionaries are not copied: a linked
browser sends its lookups and edits to the host and mirrors what the host
stores. Media chosen for an explicit Anki submission is transferred only for
that submission.

Anki carries the connection. A Chrome extension cannot listen for connections,
so both Hachidoris connect out to a small relay that the **Hachidori Relay**
add-on runs inside Anki for as long as Anki is open.

## The first time

**In the browser that has your dictionaries** nothing needs switching on:
sharing is on from install and starts by itself once the install has
dictionaries. **Settings → Sharing** says *Waiting for Anki* and offers
**Download the Anki add-on**. Double-click the downloaded
`hachidori-relay.ankiaddon` (or use **Tools → Add-ons → Install from file…**
in Anki), restart Anki, and the line becomes *Sharing through Anki.* The
button downloads the compatible
[v0.0.6 release](https://github.com/bee-san/hachidori-anki/releases/tag/v0.0.6)
from GitHub, so downloading needs an internet connection. It shows progress
while fetching and an error with a retryable button if the download fails.
The add-on has its own version; this extension pins the version it was tested
with, including in GameSentenceMiner's vendored copy.

![Downloading the Anki add-on from GitHub](assets/sharing-addon-downloading.png)

![A failed add-on download with the button ready to retry](assets/sharing-addon-error.png)

To update an existing GitHub-installed relay, install the file offered by
Settings again and restart Anki. It uses the same `hachidori-relay` package ID,
so Anki updates that add-on and keeps its saved configuration. GitHub installs
do not update automatically through AnkiWeb.

**In a second browser on the same computer** the startup page that opens on
install finds the shared Hachidori by itself: *Chrome on this computer already
has Hachidori set up, with 5 dictionaries.* One button, **Use the Hachidori in
Chrome**, links it and finishes setup. A browser that was already set up gets
the same offer under **Settings → Sharing**, with **Use it**. Linking turns
that browser's own sharing off; nothing has to be switched first.

![The startup page offering the Hachidori found in another browser](assets/sharing-startup.png)

**On another computer**, over Tailscale or your home network: on the sharing
computer tick **Also with my other computers** under Settings → Sharing. The
page lists the addresses to enter, Tailscale's first. On the other computer,
type that address into **On another computer** under Sharing and press
**Link**. Anki and the sharing browser stay on the first computer.

## Sharing this Hachidori

Settings → Sharing says what is happening in one line: *Sharing starts once
this Hachidori has dictionaries*, *Waiting for Anki on port 8771*, *Sharing through Anki*,
or *Sharing is on, but another browser on this computer is already sharing
through Anki*, in which case the section offers to use that one instead. The
linked browsers are named as they connect: *Linked: Chrome on this computer,
Chrome at 100.75.152.76.*

![Settings → Sharing on the host, sharing through Anki](assets/sharing-settings.png)

Sharing waits for dictionaries so that an empty second browser can never take
the host's place ahead of the browser with the library. It survives browser
restarts, and a watchdog alarm reconnects within a minute if Anki starts while
Chrome is idle; a lookup in Chrome reconnects immediately. Turn **Share this
Hachidori** off if you do not want it.

### With your other computers

Until you ask, the relay listens on this computer only. **Also with my other
computers** makes Anki's relay accept links from the network this computer is
on, and the page shows the addresses that reach it; `100.75.152.75` is a
Tailscale address, `192.168.1.20` a home-network one. Enter one of them in
the other Hachidori, with `:port` after it only if you changed the port.
Anyone on that network could reach the relay while the switch is on, exactly
as with AnkiConnect bound to all interfaces, so leave it off on public Wi-Fi.
Windows and macOS may ask once whether Anki may accept incoming connections;
allow it. The relay returns to this computer alone when the switch goes off or
the sharing browser closes, and the browsers linked over the network are
disconnected then.

### Imports from linked browsers

A linked browser can add a Yomitan ZIP to this Hachidori, and so can an app
that drives a linked Hachidori, such as SubMiner sending its character
dictionary when a new show starts. The archive is imported exactly as if it had
been dropped into this browser's Settings, and every linked browser sees the
result through the usual storage batches.

On a linked browser, **Add dictionaries** sends each ZIP to the host. The
browser still reads the archive's title first and asks whether to replace an
installed dictionary with that title or add the archive separately; the host
applies that choice to its own library. MDX dictionaries are imported on the
host itself.

![Add dictionaries on a linked browser](assets/sharing-linked-import.png)

An app sends four runtime messages to target `hachidori-linked-import`; a
linked Hachidori forwards them to its host, and an unlinked one imports the
archive itself:

1. `hd_import_begin` `{fileName, size, replace}` answers `{token, chunkBytes}`.
   `replace: true` replaces the dictionary with the archive's title (or its
   update source); `false` installs beside it under a numbered title. The host
   refuses an empty archive and an `.mdx` or `.mdd`; there is no size limit.
2. `hd_import_chunk` `{token, offset, data}` carries the next `chunkBytes` or
   fewer bytes as base64, in order from offset 0, and answers `{received}`.
   A chunk at any other offset ends the upload.
3. `hd_import_commit` `{token}` imports the archive and answers the same
   `report` or `error` a local import does. While another dictionary change runs,
   the import waits for it rather than failing. The upload ends with the reply.
4. `hd_import_abort` `{token}` drops an upload. The host also drops one after
   two minutes without a chunk and when its browser disconnects.

A host that accepts uploads advertises `linked-import-v1` in its hello; a
linked browser refuses the requests itself against an older host. The bytes
wait in the host's offscreen document until commit, where they go through the
ordinary import path: the same archive validation, the same revisioned commit
and the same report.

### The port

Everything on one computer uses port 8771. Change it only if something else
already uses that port: set the new one under **Tools → Add-ons → Hachidori
Relay → Config** in Anki, restart Anki, and set the same port under
**Settings → Sharing → Advanced** in **every** browser on that computer, the
one sharing and the ones that use it. A browser looks for the shared
Hachidori on its own port, so one left on 8771 says *No other Hachidori is
sharing on this computer on port 8771*. The port can be changed while sharing
is on; the browser then reconnects on it and looks again. Anki shows a
warning when the add-on cannot use its port. Browsers on other computers then
enter `address:port`.

## Using another Hachidori

After linking, the page reloads, and from then on:

- lookups, media, engine status, Note appends, settings edits, dictionary
  presentation edits, words marked as known or ignored, update checks and
  installs, recommended-dictionary installs and removals go to the host, which
  commits them through its ordinary revisioned transactions and pushes the
  resulting storage batches back;
- the host's dictionary state, settings, personal dictionary source, update
  schedules, lookup counts and marked words are mirrored into this browser's
  storage, so the popup, Settings and toolbar read exactly what they read before;
- this browser's own dictionary state, settings, personal source, update
  schedule, lookup counts and marked words are kept aside untouched, and its
  engine finishes already admitted work against them before releasing its
  worker and heap. No local dictionary file is removed. A browser started while
  linked skips engine startup; local audio and clipboard access still work;
- Anki Settings discovery and existing-setup checks, cache-only View readiness,
  availability, preflight, generation validation, duplicate checks, writes and browsing use the host's
  AnkiConnect URL, API key and selected Template. The linked browser never falls
  back to its own Anki, and its duplicate-index refresh is suspended while
  linked. The chosen Template ID is forwarded for status, View, preflight,
  submit and browse, while the host resolves its deck, note type, mappings and
  duplicate policy from the mirrored saved options. These operations and
  Template or custom-button settings writes require a host advertising
  `linked-anki-v2`; current hosts also advertise legacy `linked-anki-v1` for
  older reading browsers. A current host applies a legacy flat Anki write only
  to the first Template and applies a legacy custom-link write without removing
  custom Anki buttons. It rejects rich Template or custom-button writes from a
  client that did not advertise v2. More custom buttons' button kinds, icons
  and marker substitutions, and mining with a button's substitutions, need a
  host advertising `linked-buttons-v1`; a v2 client's custom-button write
  keeps the host's buttons and fields it does not know
  ([custom buttons](custom-buttons-and-templates.md#mining-and-ownership)).
  A popup's Anki readiness checks reach a host advertising
  `linked-preflight-batch-v1` as one batch, so a linked popup asks AnkiConnect
  no more than a popup on the host does; an older host is sent one check per
  result;
- a mining screenshot and explicitly selected capture clip still come from the
  linked browser's page or capture session. Immediately before submission it
  sends the final JPEG bytes to the host, which validates and uploads
  them as part of its ordinary queued Anki transaction;
- browser text-to-speech is planned by the host but verified and recorded with
  the linked browser's own voice and capture session. Only that final WAV is
  sent; URL pronunciation providers run on the host, so their `localhost`
  addresses refer to the host computer;
- the Import and Backup sections show that archives and backups belong to the
  host; recommended dictionaries can still be installed from here, and ZIP
  files imported here are [sent to the host](#imports-from-linked-browsers);
- **Remove all imported dictionaries** and **Reset lookup counts** are
  unavailable: they act on one browser's own data, and what a linked browser
  shows belongs to the host. Use them on the host, or unlink first.

![Settings → Sharing on a linked browser, using the shared Hachidori](assets/sharing-linked.png)

**Unlink** brings the kept state back with revisions above the mirror's, so
every open page adopts it, and removes the host's lookup-count rows. Pages open
in the linked browser before linking keep their previous reader options until
they reload; their lookups go to the host straight away.

Sharing actions from multiple Settings tabs run in order, including the initial
connection probe. Repeating **Link** keeps the original local snapshot; repeating
**Unlink** keeps the first successful restoration. A failed restoration retains
the saved state for retry, and late messages from the old connection cannot
overwrite restored settings or personal entries. Link waits for Anki work that
already began under the old role—including local media export for a linked
submission—and for an admitted duplicate-index refresh; Unlink also waits for
the linked transaction it is retiring. New Anki requests wait for either
transition, and duplicate-index alarms or settings changes wait for it before
deciding whether local Anki is active. Restarting a linked browser restores that
role before local Anki or update alarms can run. Switching to another host fails
requests owned by the old connection instead of leaving them hung or sending
them to the replacement. A write whose frame was already sent reports that its
outcome is unknown and is never retried automatically; a write still waiting
for the old connection is safe to retry. Replies and storage batches from an
obsolete link generation are ignored. Each host
worker also gives mining and browse requests a host-specific configuration key,
so a result or note ID from another host, the local browser, a pre-restart
worker or an older host Anki configuration is rejected even if its generation
number happens to match. The host drops a late reply if its relay socket or
client session has since been replaced, even when the relay later reuses the
same client ID.

The sharing browser and Anki must be running for a linked browser to look
anything up: when they are not, lookups fail with *The linked Hachidori is not
reachable* and the Sharing section says so; the linked browser reconnects by
itself once they are back. Mining also requires AnkiConnect and the selected
Template's deck/note type on the host. A host without `linked-anki-v2` keeps
dictionary sharing working but reports Template-aware mining unavailable until
it is updated.
The GameSentenceMiner overlay's Hachidori links the same way; its Electron
runtime needs nothing beyond the WebSocket.

## What the host shares

- lookups, media, styles and engine status;
- reader and Design settings, dictionary state, groups, aliases and order, the
  personal dictionary source, update schedules, lookup counts and the words
  marked as known or ignored for word highlighting, pushed to every linked
  browser as the same storage batches the host writes;
- Note appends, settings and presentation edits, Mark as known and Ignore,
  update checks and installs, recommended-dictionary installs and removals made
  in a linked browser, which the host commits through its ordinary revisioned
  transactions;
- Anki Settings discovery and existing-setup checks, status, preflight,
  duplicate and generation checks, note writes and browsing. Endpoint
  credentials or mappings supplied by a linked request are ignored; only the
  host's saved Anki Templates and shared connection settings are used. A
  selected Template ID is allowed through existing-setup checks, and a missing
  Template fails visibly instead of falling back to the first one.

Backups happen on the host, and local-file imports from a linked browser are
[sent to it](#imports-from-linked-browsers). Pronunciation playback and
external links run in each browser. During mining, URL pronunciation providers
run on the host while browser speech, screenshots and continuous-capture
ownership stay in the reading browser. Their explicitly submitted final media
and the complete Anki transaction go through the host. A screenshot request
carries the selected Template ID through the reading browser's worker so only
that Template's `{screenshot}` choice can authorize it.

## Languages

A host with one language, Japanese, shares exactly as described above. Once
it has a second language ([languages.md](languages.md) section 17.3), each
linked browser receives what it can read:

- **Browsers from before languages** (an older Hachidori, or the copy inside an
  older GameSentenceMiner) receive the host's **Japanese view**: its Japanese
  settings, its Japanese dictionaries in their order (every other dictionary
  shown disabled, other languages' personal dictionaries left out), its
  Japanese personal dictionary, lookup counts and marked words. Their edits
  go to the Japanese profile, whatever language the host reads in, and they
  cannot delete a dictionary another language uses. If the host has no
  Japanese profile, their lookups find nothing and their edits are refused,
  except edits of settings shared by every language.
- **Browsers that know about languages** opt in: they send the languages
  their own Hachidori has, and receive every profile as the host stores it.
  Each browser still chooses the language it reads in itself; the choice is
  never shared. Settings → Advanced → Languages on such a browser changes
  the host's languages, offering those both Hachidoris have.
- A browser that **lacks one of the host's languages** (a language arrived
  with a newer Hachidori on the host) is refused at opt-in and works as an
  older browser does until it is updated. Settings → Sharing says which
  language it needs: *Update Hachidori in this browser to use Vietnamese from
  Chrome.*

When the host adds or removes a language in a way that changes what a
browser should receive, that browser reconnects by itself once its running
requests have answered; meanwhile its edits are refused with *The linked
Hachidori is changing its languages. Try again.*

### The protocol

A host whose records have profiles adds `language-profiles-v1` to its `hello`
capabilities, and its `hello` snapshot is the Japanese view. A single-profile
host sends today's `hello`, today's replies and one `broadcast` storage frame
per change, so nothing changes for Japanese-only installations or for
existing clients. The client's `hello` never changes.

1. **Opt-in.** A client that sees the capability, before it stores the
   `hello` snapshot, sends `hd_language_profiles_opt_in { languages: [<its
   pack codes>] }` to `hoshidicts-worker`. The host answers in one turn of its
   storage queue: it reads the shared records, compares the client's codes
   with every language they hold (a profile, a personal dictionary, a
   personal document with text, a lookup-count entry, or a marked word), and
   records the outcome for that connection. The reply is `{ optIn:
   "accepted" | "refused", snapshot, missingLanguages, hostLanguages }`: the
   records as stored when accepted, the Japanese view when refused. The host
   holds the client's change frames until the reply is sent; the client
   discards any that arrive before it, and stores the reply's snapshot
   instead of the hello's. A new link's probe connection opts in the same way,
   so the link stores the opt-in reply's snapshot. The client reports the
   outcome as `hd_sharing_status.sharing.client.languageProfiles`
   (`{ capability, optIn, missingLanguages, hostLanguages }`), only while
   the host has the capability.
2. **Change frames.** With profiles, the host sends each connection its own
   `storage` frame (`send`, not `broadcast`): the records as stored to an
   opted-in connection, the Japanese view to any other, with only the lookup
   rows of Japanese's count generation.
3. **Replies.** To a connection that has not opted in, the host gives the
   Japanese view in every reply field that carries options, dictionary state or
   a personal document: `hd_options_write`, `hd_state_read`, `hd_state_cas`,
   `hd_custom_read`, `hd_custom_cas`, `hd_custom_save`, `hd_custom_append`,
   `hd_apply_state` and `hd_remove`, conflicts included. It ignores a
   `profileId` from such a connection, so its requests mean the Japanese
   profile.
4. **Requests.** `hd_profile_add` and `hd_profile_remove` are forwarded to
   `hoshidicts-offscreen` (both mutating) from an opted-in connection only;
   the host refuses an add for a language it has no pack for (*The linked
   Hachidori does not have Arabic. Update it and try again.*).
   `hd_language_selection_write` is never forwarded.
   The linked Anki, Anki setup and linked-import requests keep a validated
   `profileId`; the upload host passes it to the import.
5. **Forced reconnections.** A connection must reconnect when a commit
   changes what it should receive: the records leave the single-profile shape,
   an opted-in connection would receive a language it lacks, or a refused
   connection would now be accepted. From that commit the host sends it no
   change frames and treats it as not opted in if it would receive a language
   it lacks; requests it sends afterwards are dispatched unless their replies
   carry records, which are refused with *The linked Hachidori is changing its
   languages. Try again.*; requests already running finish with their replies,
   and the host sends the relay `close` for that client once they have. The
   client says `hello` again and receives the new revisions in one projection.
   The relay's own API connection keeps no mirror and is not closed.

Unlink keeps the linked browser's own languages as before: each language's
personal document comes back one revision above the higher of the kept and
the mirrored revisions, its own lookup counts stay, and its language choice
returns with it (or goes, when its records are Japanese-only).

## The relay

[hachidori-anki](https://github.com/bee-san/hachidori-anki) owns the add-on:
a few hundred lines of Python on Anki's
own runtime, with the port as its only setting. The host connects to `/host`,
linked browsers to `/link`, and the relay forwards text frames between them
without reading them. Its rules are few: a handshake's `Origin` must be a
browser extension, so web pages cannot reach it; `/host` is accepted from this
computer only; a second host is told that another browser already shares; and
a browser linking while no host is connected is refused and retries. There is
no password or token. On the host's `network` frame the relay swaps its
listening socket between this computer and every interface (Linux refuses a
wildcard bind beside a loopback listener) and answers with the addresses other
computers reach it at, found from the routes to Tailscale's resolver and to the
default route without sending anything. In a checkout of that repository,
run it without Anki with `python3 addon/server.py --port 8771`.

Socket writes never wait while holding the shared relay state lock. A healthy
connection sends directly; a socket that fills its send buffer queues the rest
of that frame and later frames in order, with its own drain thread. Other
browsers can keep looking up words and receiving keep-alives while it catches
up. Turning network sharing off or losing the host interrupts stalled sends;
a partly sent frame ends with transport shutdown rather than a malformed close
frame inserted into its payload.

## Other apps: the relay's Yomitan API

Relay v0.0.4 also serves the HTTP API that
[yomitan-api](https://github.com/Kuuuube/yomitan-api) gives Yomitan, on
Yomitan's port 19633, answered by the sharing Hachidori: `/termEntries`,
`/kanjiEntries`, `/ankiFields`, `/tokenize`, `/yomitanVersion`. Tools written
for that API, such as
[backfill-anki-yomitan](https://github.com/Manhhao/backfill-anki-yomitan),
work with Hachidori's dictionaries without changes. `GET /dictionaries` lists
the installed dictionaries and `GET /dictionaries/<id>` downloads one as the
archive **Backup & restore** accepts, so another app on the network can copy a
library instead of only sending lookups.

`/ankiFields` takes the same markers for one dictionary as **Settings → Anki**,
so these work in backfill-anki-yomitan too:

- `{single-glossary-NAME}`, where `NAME` is the dictionary's title or its
  Display name with spaces written as hyphens and other punctuation left out:
  `言ノ果テ ことば` is `{single-glossary-言ノ果テ-ことば}`. Typed with the space,
  it gives an empty field.
- `{single-glossary-id--PACKAGE-ID}`, where `PACKAGE-ID` is the dictionary's
  package ID.

Copy the marker from the dictionary's Details under **Settings → Dictionaries**.

The field also stays empty when that dictionary has no entry for the result the
API returns. Set backfill's Reading Field: without it, backfill asks for the
first result only, which can be another reading of the word.

Relay v0.0.5 adds Yomitan's `/ankiCardFormats`: the **Settings → Anki**
Templates as Yomitan card formats, in Template order, so the first is the
Template the popup's Anki button uses. Each format carries the deck, the note
type and every field's marker template and overwrite mode; a Template still on
the older per-field mapping answers the rows mining builds from it. The answer
never carries the AnkiConnect address or key, tags or duplicate settings.
Tools such as GSM Companion and Yomine fill their field setup from it and
render the markers with `/ankiFields`. Every format is a `term` format, since
Hachidori mines term notes only. No `profileIndex`, or `0`, selects the
Japanese profile's Templates, as every older GameSentenceMiner expects; with
other languages, `1`, `2` and so on select the other profiles in the order
Settings lists them, and an index past the last is an error, as in Yomitan
([languages.md](languages.md) section 12).

The relay forwards each request to this browser as an `hd_api_*` runtime
message (the contract is
[docs/host-contract.md](https://github.com/bee-san/hachidori-anki/blob/main/docs/host-contract.md)
in the relay's repository), and this browser advertises `hoshidicts-api-v1` in
its hello so the relay knows it can. The relay's own connection uses the origin
`relay://yomitan-api`; Settings → Sharing does not count it as a linked
browser. Anki fields are rendered by the same code as mining, so `{audio}`
brings the selected pronunciation source's file, **Settings → Anki → Smaller
Anki cards** compacts the rich glossary markers while it is on, and the
dictionary images the fields show arrive as media the caller writes into Anki.
There is no MeCab: `/tokenize` scans with
the dictionaries. Like the relay, the API has no authentication; it listens
on this computer only unless **Also with my other computers** is on.

## Tests

`node --test test/sharing-protocol.test.mjs test/sharing-client.test.mjs
test/linked-import.test.mjs test/anki-client-media.test.mjs
test/sharing-settings.test.mjs test/anki-addon.test.mjs` checks the wire
contract, linked uploads and their refusals, capability fallback,
Anki request allowlists and media limits, covers the Settings section with
jsdom, and verifies pinned binary downloads, HTTP/network failures, progress
across polls and retry. The relay's raw-socket, packaging, slow-peer and
optional installed-Anki checks live in
[hachidori-anki](https://github.com/bee-san/hachidori-anki#develop-and-test);
release v0.0.4 adds the Yomitan-compatible API and dictionary downloads on
top of v0.0.3's ordered large-frame, shutdown and Python 3.9 idle-timeout
regressions, v0.0.5 adds `/ankiCardFormats`, and v0.0.6 admits Hachidori for
Firefox's `moz-extension://` origin.
`node --test test/api-host.test.mjs` covers this extension's
answers to the relay's `hd_api_*` requests against a fake engine.

The extension smoke suite's sharing-host and sharing-client stages cover the
service worker's side against fake sockets. `node test/chrome-sharing.mjs`
runs two real Chromes: the host imports a fixture, handles a simulated failed
add-on download, then retries the actual pinned GitHub release from Settings
and runs its relay with its API, which is asked for lookups, Anki fields
(one dictionary's title and package-ID markers among them),
card formats, tokenizing and a dictionary download over HTTP. The second browser links,
looks a word up, edits shared state, runs Settings discovery/setup checks, captures a page-local JPEG and
mines it through a mocked host AnkiConnect while a healthy client endpoint
remains unused. The linked browser's Settings then replaces the host's fixture
with an uploaded copy and looks a word up in it. The suite also
rejects a stale generation and host Anki failure, survives the host closing
and relaunching, unlinks back to its own state, and links again through this
machine's network address until the host stops sharing on the network.

For offline testing or a coordinated add-on change, set
`HACHIDORI_ANKI_ADDON=/path/to/hachidori-relay.ankiaddon` to serve a locally
built archive at the pinned URL in the test browser. Otherwise the suite
downloads the live release. See the [test harness guide](../test/README.md).

Languages: `node --test test/sharing-profiles.test.mjs` runs the host, older
and profile-aware linked browsers and an in-memory relay through the
service worker's own sharing code, and `test/chrome-languages/sharing.mjs`
(run by `node test/run.mjs chrome-languages`) does the same with real Chromes,
the released Hachidori as the older browser and the pinned relay.

## AI configuration through MCP

The [MCP configuration bridge](mcp.md) lets hachidori-mcp use the same relay to
configure languages and settings and install userscripts. It advertises
`mcp-configuration-v1` and preserves ordinary linked browsers' local language
selection.
