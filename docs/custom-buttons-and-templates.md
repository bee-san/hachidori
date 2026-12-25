<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Custom buttons and Anki Templates

Custom buttons live under **Settings → Design**. A button either opens an
HTTP(S) URL template or mines the current result to Anki with a chosen
Template. Link buttons support `%w` for the word, `%r` for its reading and `%s`
for the sentence. `%s` is the sentence Anki's `{sentence}` gets: for
highlighted or dragged text, the sentence the selection starts in, read as a
hover over its first character reads it. Anki buttons use the same readiness, duplicate, media and
transactional write path as the built-in Anki action.

![Link and Anki custom buttons in Settings](assets/custom-buttons-settings.png)

Templates live under **Settings → Anki**. Each Template has a stable identity
and a user-editable name, and contains one deck, note type, tag list, field
mapping, screenshot choice and duplicate policy. The AnkiConnect URL and API
key remain shared connection settings. The first Template powers the ordinary
built-in Anki button, so a profile with one Template works as before without
needing a custom button.

The native kanji view also offers the built-in Anki action and custom Anki
buttons. To use a separate kanji deck or note type, create a Kanji Template and
switch on its **Use for kanji**: the kanji view's built-in Anki button then
mines with it, while word results keep the first Template (#790). One Template
at a time is the kanji Template; without one, the kanji view uses the first.
A custom button can choose it too. Map its fields to `{character}`,
`{onyomi}`, `{kunyomi}`, `{stroke-count}` and `{glossary}`. The glossary includes
the displayed dictionaries' readings, meanings and details; the dedicated
reading markers combine unique readings in dictionary order. Kanji markers
stay empty on ordinary term results. Existing `{expression}`, sentence,
frequency and screenshot mappings work in the kanji view too. Default mines the
displayed dictionaries together; JL, Bee and Nazeka mine each dictionary's own
entry, as their term actions do.

![The second of two Anki Templates](assets/anki-templates-settings.png)

The Template manager supports previous/next navigation, direct selection,
creation, duplication, reordering, renaming and deletion. Every control is a
native keyboard-focusable control. Deletion is blocked while a custom Anki
button refers to the Template, with the referring button named in the error.
If storage from an older or interrupted writer nevertheless contains a missing
Template ID, its button remains visible and disabled with an explicit error; it
does not silently mine with another Template.

Every Anki field mapping is an editable marker combobox. Open the list from its
button or with an Arrow key to browse every supported marker and a short
description. Typing filters the list around the marker at the cursor. Arrow
keys, Home and End move the active option; Enter explicitly inserts it at the
selection. Escape closes the list, Tab leaves the field, and Shift+Enter remains
available for literal multiline text. Pointer selection inserts through the
same path.

The text area remains the source of truth. A highlighted suggestion is never
accepted by Escape, Tab, focus exit, paste or IME composition. Literal text,
unknown or repeated markers, tabs, spaces and newlines are stored exactly as
entered. Unknown markers stay editable and produce a visible validation error;
they are not rewritten while another setting or Template is edited.

![An editable Anki marker combobox with descriptions](assets/anki-marker-combobox-settings.png)

![A link button, a second-Template Anki button and a missing-Template error in a real lookup](assets/custom-buttons-popup.png)

## More custom buttons

More custom buttons makes the popup's action row hold any button rather than a
fixed set, so a request for one more button is a button someone adds in
Settings rather than code in Hachidori. Design → Custom buttons offers:

- **Ready-made buttons.** *View in Anki*, *Mine as kana* and *Search Jisho*
  fill the form with a complete button to change or add as it is.
- **Run an action.** Any keybind action of the popup (Settings → Keybinds) as
  a button, with its argument: View notes, Add note, Play audio or Play audio
  from source, Mark as known, Ignore, Toggle option, moving between entries
  and dictionaries, Back and Forward, Close. The button acts on the result
  whose row holds it, as the key acts on the current one. A button whose
  action has nothing to act on hides: **View notes** shows only on a result
  that is already in Anki, so it sits beside Overwrite or Add duplicate and
  opens the notes in Anki's browser (#555, #765); Play audio shows only where
  the result has pronunciation. The View notes keybind opens those notes too,
  not only when the Anki button itself has become View.
- **Other markers** on a Send to Anki button: lines of `{marker} → {marker}`,
  each a marker the button's Template uses and the marker it writes in its
  place. The button keeps the Template's deck, note type, fields and duplicate
  policy. *Mine as kana* (#770) writes `{reading}` in place of `{expression}`,
  `{furigana}` and `{furigana-plain}`, so `拗れる` is mined as `こじれる` with
  the definitions gathered under `拗れる`. `{glossary} →
  {single-glossary-jitendex}` makes a button that mines one dictionary's
  definitions, and a button per dictionary chooses the dictionary for each
  card. Settings refuses a marker it does not know.
- **Tell a user script.** A button that does nothing itself: a user script
  answers it ([User scripts → Custom buttons](user-scripts.md#custom-buttons)).
- **Icon.** Any button may show an icon in place of its name, which stays its
  accessible name and tooltip.

Default places custom buttons after the built-in actions, in list order. JL
and Crystal, which come from
[hachidori-themes](https://github.com/bee-san/hachidori-themes), show their
first two custom buttons as their own icons (Open for a link, an Anki card
otherwise) and the rest under More; a chosen icon is on the button as
`data-custom-button-icon` for a theme to use. To hide a built-in button, use
Design → Custom CSS, for example
`.gsm-hoshidicts-mine-button { display: none; }` beside a custom button that
mines with the same Template.

## Choose the definition to export

Map a field to `{glossary-selection}` to send one dictionary's definition to
Anki (#681). In the popup, select some text in the definition you want and
press Add: the field gets that dictionary's whole definition, with the text you
selected in bold. Selecting a dictionary's name chooses its definition without
making anything bold. With nothing selected in a definition, the field gets
the first available definition, as `{glossary-first}` does.

There is nothing to switch on and no extra button in the popup. The selection
is read when Add is pressed, by the built-in Anki button, a custom Anki button
or the Add keybind, exactly as `{popup-selection-text}` reads it, and nothing
is remembered afterwards. Without a pointer, open the dictionary's tab in
Default, or use the dictionary's own Add in JL, Bee and Crystal: both mine only
that dictionary, so the field gets its definition. `{glossary}`,
`{glossary-first}` and `{popup-selection-text}` are unchanged.

The passage is found by its text rather than copied from the popup: Hachidori
sends the selected characters and how many times they occur earlier in that
dictionary's definition, and the Anki exporter makes the same occurrence bold
in the field it renders itself. A repeated word is therefore bold where you
selected it, across line breaks and formatting. If a theme's plain-text layout
adds characters the Anki field does not have, such as list numbers, and the
selection includes them, the definition is exported without bold.

### Monolingual and bilingual fields

To keep one field monolingual and another bilingual whichever dictionary has
the word, put your dictionaries into two
dictionary groups under **Dictionaries → Groups**, choose
them under **Settings → Anki → Definition fields**, and map fields to
`{monolingual-definition}` and `{bilingual-definition}`.

Each field gets the definition you selected text in when its dictionary is in
that field's group. Otherwise it gets the first dictionary in the group, in the
group's own order, that has the word. A group that is not chosen, was removed
or has no dictionary with the word gives an empty field. So with MainDefinition
mapped to `{glossary-selection}`, selecting a monolingual definition changes
MainDefinition and the monolingual field, and the bilingual field keeps its
group's first definition.

The two choices are settings of the language profile (`ankiMonolingualGroup`
and `ankiBilingualGroup`, each a group ID or empty) and apply to all of its
Templates. They travel through backups and linked browsers like any other
setting; a linked browser mines with the host's groups. The groups'
dictionaries are part of the checked Anki configuration only for a Template or
button that uses these markers, so regrouping dictionaries between a check and
Add refuses that Add, and never invalidates lookups.

`node test/chrome-glossary-selection.mjs` selects a repeated passage with a
real pointer in Default, JL, Bee, Nazeka and Crystal, mines through a fake
AnkiConnect, and saves the Definition fields pickers through Settings.

## Japanese pitch accent graphs

Import a Japanese pitch-accent dictionary under **Settings → Dictionaries**,
then map an Anki field such as `Graph` to `{pitch-accent-graphs}`. For a graph
with kana under each mora, use `{pitch-accent-graphs-jj}` (Jidoujisho style).
Both export inline SVG that follows the card's text color and font size.

Graph fields contain no dictionary names, as in Yomitan. Each dictionary's
variants are kept in source order, one line per dictionary. The final hollow
symbol shows the pitch of a following particle, distinguishing a flat accent
from a drop after the last mora. Numeric downstep positions and explicit `H`/`L`
patterns are supported. A pattern may include one extra level for the particle.
Without one, the standard graph leaves the particle low, as Yomitan's graph
does, and the kana graph continues the final level. Missing, transcription-only
or invalid pitch data leaves the graph field empty.

Existing graph mappings produce SVG on the next mining operation; stored notes
are not migrated. Text and position markers keep their existing output. Use
`{pitch}` for nasalization and devoicing annotations, which graphs do not show.

The standard and kana-labelled fields mined from the test pitch dictionary:

![Pitch graphs on a light card](assets/anki-pitch-light.png)

![Pitch graphs on a dark card](assets/anki-pitch-dark.png)

## Stored model and migration

`options.anki.templates` is the canonical ordered Template list. Template IDs
do not change when their names or positions change, so custom-button references
survive edits. `options.customButtons` is the canonical ordered button list:

```text
anki: {
  url,
  apiKey,
  templates: [{
    id, name, kanji?, deck, model, tags, fields,
    duplicateScope, duplicateBehavior,
    captureScreenshot, fieldTemplates
  }]
}

customButtons: [
  { id, type: "link", label, url, icon? },
  { id, type: "anki", label, templateId, markers?, icon? },
  { id, type: "action", label, action, argument, icon? },
  { id, type: "script", label, icon? }
]
```

`action` and `script` buttons, `icon` and `markers` belong to More custom
buttons. `action` is an id from `BUTTON_ACTIONS` in `reader-options.js`, the
keybind actions whose scopes include the popup, and `argument` is normalised as
a keybind's. `icon` is one of `BUTTON_ICONS`. `markers` maps a lower-case marker
name to the one written in its place and is left out when empty. A Template
stores `kanji: true` only while it is the kanji Template.

Normalization performs both legacy migrations:

- a flat `options.anki` configuration becomes the `default` Template named
  `Default`, preserving its deck, note type, tags, simple or advanced field
  mappings, duplicate policy and screenshot choice;
- `options.customLinks` becomes link-type custom buttons with deterministic
  `legacy-link-N` IDs, preserving labels, URL templates and order.

The normalized Anki object also projects the first Template through the former
top-level fields. This keeps older setup, recovery and compare-and-swap callers
compatible. If such a caller spreads a normalized Anki value and edits those
top-level fields, normalization applies the edit to the first Template rather
than rejecting or losing it. `customLinks` remains a derived link-only
projection for older popup and host boundaries; new writers use
`customButtons`.

## Mining and ownership

The built-in action binds to the first Template. Each custom Anki action carries
its selected `templateId` through cached View readiness, status, preflight,
submit, browse and screenshot requests. Configuration digests include the
Template identity, so a result prepared for one Template cannot be submitted
through another. The worker re-reads that Template before mutation and all Anki
writes still use the existing singleton mutation queue.

The scheduled compact duplicate and maturity index remains scoped to the first
Template. Other Templates use the same live duplicate search and final
authoritative submission check; a cache row for the built-in Template cannot
answer for another destination. Confirmed writes, overwrite behavior,
`{screenshot}`, pronunciation and screenshot cleanup keep their existing
request ownership.

For a linked browser, the selected Template ID is explicitly allowed through
the sharing protocol, including existing-setup checks. The host resolves it
against its saved, mirrored configuration and owns status, duplicate checks,
writes and browsing. The reading browser still owns its page screenshot and
capture session, then sends the final bounded media with the request. Endpoint
credentials and field mappings supplied by a linked request are ignored.
Template-aware mining and Template or custom-button settings writes require a
current host advertising `linked-anki-v2`; current hosts also advertise legacy
`linked-anki-v1` so an older reading browser can keep using the first Template.
When that older browser writes its flat Anki settings, the current host updates
only the first Template and preserves its ID, name and every additional
Template. Legacy `customLinks` edits replace only the link-button subsequence,
preserving custom Anki buttons and stable IDs for retained links. A legacy
client that tries to write the richer Template or custom-button representation
is rejected.

A custom Anki button with `markers` names itself beside its Template as
`buttonId` in every readiness, write and browse request. The worker reads the
button from its own saved settings and renders the Template's fields with its
substitutions, as part of the configuration digest, so a reply checked for the
plain Template cannot be submitted through the button. A button removed, moved
to another Template or left without substitutions is unavailable rather than
mining with the Template alone. The cache-only View check does not answer for
such a button, since the index holds the Template's own expressions.

A reading browser forwards a request naming a button only to a host that
advertises `linked-buttons-v1`; an older host reports the button unavailable
instead of mining with the Template alone. Saving a button list that holds
More custom buttons' kinds, icons or substitutions also needs that capability.
When a reading browser with `linked-anki-v2` but not `linked-buttons-v1` saves
its list, the host keeps its action and script buttons where they were and the
icons and substitutions of the buttons that list still has.

Overlay hosts can independently advertise link-button support. Link buttons
use the existing host-opened external URL boundary. Anki buttons remain ordinary
mining actions and follow the linked/local ownership rules above.

## Browser evidence and interaction timing

The task-specific harness uses Chrome for Testing 152.0.7977.75, the production
Settings page and popup, a fresh extension profile, an imported dictionary
fixture, and an isolated Anki 24.11 collection. It exercises marker filtering,
keyboard and pointer selection, free-form text, clipboard input, IME
composition, validation, focus exit and the browser accessibility tree. It
also switches between two Templates with distinct invalid drafts, reloads
Settings, and proves that both drafts remain byte-for-byte unchanged before
installing valid mappings and mining two notes:

- the custom **Sentence card** button writes the Sentence Template to its own
  deck and note type, including the selected Template's `{screenshot}` field;
- the built-in action writes the first Word Template to a different deck and
  note type;
- a custom button with a missing Template stays visible and sends no request.

The same run switches between two Templates 40 times. Each sample starts with
the production previous/next click, waits for two animation frames, and forces
the manager's final layout read. The retained sample measured a 33.33 ms median,
33.39 ms p95 and 33.42 ms maximum. Raw samples are in
[`anki-template-switch-timing.json`](assets/anki-template-switch-timing.json).
This measures the static Settings interaction and render path; it is not an
Anki or dictionary-engine benchmark.
