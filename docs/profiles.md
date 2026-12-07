<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Profiles

Issue #796 asks for profiles that work like Yomitan's: several complete sets
of settings and dictionaries, and conditions that choose one automatically by
website, held key or popup level, with a default when nothing matches. This
page is the contract for that work. It builds on the language profile layer
of [languages.md](languages.md), which already gives each profile its own
settings, dictionaries, Anki Templates and pronunciation sources, and on its
language rules (section 8.1), which already choose a profile per lookup.

The owner chose the shape on 2026-11-27:

- **Scope.** A profile carries everything Yomitan's does. Besides what a
  language profile holds today, the reader's activation key or button, lookup
  mode, delays, child-popup mode, nesting depth, popup size, scale and toolbar
  position, and source highlight become profile settings. The machine's
  settings stay global: the AnkiConnect address, backups, sharing, memory
  modes, keybinds, Custom JavaScript and the experimental switches.
- **Placement.** Settings has a Profiles section of its own, behind
  Experimental features → Profiles while the feature settles, and it works
  for a Japanese-only reader.
- **Quick switch.** The toolbar shows the profile a tab uses and offers to use
  another on that site.

It arrives in three pull requests, each usable on its own:

1. Named profiles, several per language, and the Profiles section with the
   rules (this page, sections 2-9).
2. The activation and popup settings above as profile settings, so "no key on
   Netflix, Shift elsewhere" works (sections 7.1 and 7.2).
3. The toolbar's quick switch (section 10).

## 1. Terms

Profile, active profile, edited profile and profile in effect keep their
meaning from [languages.md section 2](languages.md#2-terms). The **default
profile** is this page's name for the active profile: the one lookups use when
no rule picks another. A **copy** is a profile made from another profile of the
same language.

## 2. Names

A profile may have a `name`, text the reader chose, trimmed. A profile without
one is called by its language, as every profile was before. Names are not
unique and are not part of a profile's identity, which stays its id.

## 3. Storage

`options.profiles[]` gains the optional `name` beside `id` and `language`:

```json
{"id": "p-6f1c…", "language": "ja", "name": "Video", "settings": {…}, "packSettings": {}}
```

`normaliseProfile` keeps a non-empty trimmed name and drops anything else, so
every write through `applyOptionsPatch` keeps it. The single-profile shape of
[languages.md section 4.5](languages.md#45-the-single-profile-shape) is
unchanged: one Japanese profile has no name and no `profiles` record, so
naming needs a second profile.

`languageSelection` keeps the active profile and the rules exactly as
[languages.md section 4.4](languages.md#44-languageselection-installation-local)
describes. A rule is Yomitan's condition group: its conditions must all
match, and the first matching rule wins.

`hd_state_read` replies with records that have profiles gain
`profileLanguages`, each profile's language by id, which the engine uses to
place personal packages (section 5.1). A browser that has not opted into
language profiles never sees it.

## 4. Ids, the Japanese profile and the switch

A language's first profile keeps the language's code as its id, as in
version 1. A copy gets a generated id that is never a language code
(`p-` and a UUID from Settings), so no copy can be mistaken for another
language's first profile. Backups accept both and refuse a profile whose id is
another language's code.

The profile with the id `ja` stays the Japanese profile that older code,
older linked browsers, version 3 backup views and the Relay API know. It can
be removed only once it has no copies left (section 5.3), so a Japanese copy
never exists without it, and `japaneseProfileId` (`ja`, else the first
Japanese profile) only falls back for records written elsewhere.

**Experimental features → Profiles** (`experimental.profiles`) reveals
Settings → Profiles. While it is on, lookups may use any Japanese profile: the
default profile may be a copy, the rules apply, and Settings may show any
Japanese profile. Another language's profiles still need Multiple languages
(`profileUsable`). Off, lookups use the `ja` profile, as they did, unless
Multiple languages is on; the profiles, their names and the rules are kept.
Turning it off first moves Settings to the `ja` profile when the profile it
shows would no longer be usable, saving or refusing pending edits as Settings
shows does.

## 5. Requests

### 5.1 Copy

`hd_profile_add` with a `profileId` copies the profile `copyFrom` names under
that id and `name`. The language must be the source's, and the id must be new
and must not be a language code. The worker copies the source's settings
(Templates, custom buttons and dictionary selections included) and pack
settings verbatim. The engine copies its dictionary list with the enabled
flags, and its tab groups under new group ids, which stay unique across
profiles. Nothing is loaded or compiled. The first copy converts the
single-profile records as adding a language does.

A personal package is placed in every profile of its language, copies
included: `mergeEngineDictionaries` takes each profile's language from
`profileLanguages` instead of assuming the id is the language.

### 5.2 Rename

A name is written by `hd_options_write` with `profileId` and `profileName`
(text; empty or blank removes the name) through the same revision
compare-and-set as every options write, so linked browsers forward it to
their host like any setting.

### 5.3 Remove

`hd_profile_remove` names the profile and, from Settings, its `language`,
since a copy's id is not one. Removing one of a language's profiles while
another remains keeps the language's personal dictionary, lookup counts and
marked words, and the personal package stays in the remaining profiles. Such a
removal cannot erase them (`language-in-use`); the language's last profile can,
from Advanced → Languages, as before. The `ja` profile cannot be removed while
it has copies (`profile-original`). Removing the default profile, or the last
copy, behaves as removing a language does: the default moves to Japanese, the
profile's rules go, and one Japanese profile left converts the records back.

## 6. Settings → Profiles

The section follows Dictionaries in the rail and the section picker, and is
hidden, with `#profiles` leading to Advanced, while the switch is off.

**Your profiles** lists the profiles lookups may use, each row with:

- the default choice (a radio group, shown with two or more profiles), which
  writes `languageSelection.activeProfileId`;
- the name, a text field once there are two profiles, with the language's
  name as its placeholder, written when it changes or on Enter, and restored
  by Escape;
- the profile's language (shown when Multiple languages is on or a profile
  reads another language), its dictionary count, how it is activated
  ("Hold Shift", or "No key"; section 7.1), and **Default** and
  **Settings shows** badges;
- **Edit settings**, pressed as **Shown in Settings** for the edited profile,
  which makes it the profile every other section changes;
- **Copy**, which saves pending edits, copies the profile as "{name} copy",
  shows the copy in Settings and focuses its name;
- **Remove**, except on the last profile and on `ja` while it has copies,
  which asks first in a row under the list, with Cancel focused.

**Switch profiles automatically** is the rules card of the Languages tab
(`profile-rules-settings.js`) with the profiles' names, shown here with two or
more profiles. While Profiles is on, the Languages tab does not show it.

The sidebar link under Resume setup names the profile Settings shows
("Settings shows Video") and leads here while Profiles is on, and to Advanced
→ Languages otherwise.

The Languages tab shows each profile's name before its language, and its
removal question offers no erase while another profile of the language
remains.

## 7. Lookups

The content script applies the rules while Multiple languages or Profiles is
on, to the profiles lookups may use, which it works out when the records
change rather than at each scan. Automatic switching from the page's language
needs Multiple languages, and keeps the active profile when it already reads
the page's language rather than moving to the language's first profile.

### 7.1 Reader settings

How a profile is read is its own: the activation key or button
(`activationKey`), the lookup mode (`lookupMode`), the hover delays
(`scanDelayMs`, `definitionScanDelayMs`), the hide delay and hide-on-exit
(`popupHideDelayMs`, `hidePopupOnCursorExit`,
`hidePopupOnCursorExitDelayMs`), the child-popup mode and nesting depth
(`definitionLookupMode`, `popupNestingMaxDepth`), the popup's width, height,
scale and toolbar position (`popupWidthPx`, `popupHeightPx`,
`popupScalePercent`, `popupToolbarPosition`) and the source highlight
(`sourceHighlightEnabled`). `PROFILE_READER_KEYS` lists them; they are
profile keys like any other, so Settings edits them for the profile it shows,
a copy takes its source's, and backups and linked browsers carry them with
the profile. Enable lookups, Google Docs, keybinds, Custom CSS and the other
keys of `GLOBAL_OPTION_KEYS` stay shared.

These keys were global before, at the top level of the record. Each profile
starts from the value the installation had: a profile that does not hold one
of them reads the record's top-level value (`profilesWithReaderKeys`), and the
next options write stores the values in every profile and drops the top-level
ones. Nothing is rewritten until then, and no write is made for it. A backup
taken before the move validates as the same record in today's layout
(`withReaderKeysInProfiles`). A patch from code that predates profiles, an
older linked browser's or the retired `modifier`, changes the Japanese
profile, as its other profile keys do. An overlay's hover default
([overlay mode](overlay-mode.md)) goes to each profile that never chose a
mode, and its local keys to every profile, as before.

A single-profile record is unchanged: its keys are where they were.

### 7.2 The reader's profile

A frame is read as one profile says: that profile's reader settings decide
which key activates a lookup, how long a hover waits, and how the popups are
sized and closed. It is the profile the first rule names whose conditions
match the frame's address and the modifier keys held now, at popup level 0;
without one, the default profile. The reader chooses again when a modifier
key is pressed or released, when the address changes and when the rules or
the profiles do, as Yomitan re-evaluates its options when a modifier changes.

- **A website rule** gives that site its profile's activation: a Video profile
  with No key reads `youtube.com` on hover while every other site still waits
  for the default profile's Shift.
- **A Key held rule** makes its profile the one read while the key is held.
  When that key is also the profile's activation key (Alt → the profile
  activated by Alt), holding it looks the word under the pointer up in that
  profile, and a modifier that becomes the activation key while held counts as
  pressed. A rule whose profile is activated by another key needs both.
- Releasing every key leaves a shown popup, or a lookup on its way to one,
  with the profile it was opened under, so a popup that stays open keeps its
  size and its own rule for closing. The next key that picks another profile
  takes over, and otherwise the reader returns to the address's profile once
  the popup has closed.

The profile a lookup's results come from is still chosen per lookup (the
rules with the popup level, then `lang`), so a child popup may show another
profile's dictionaries; the reader settings stay the frame's. The search and
startup pages are read as the default profile. The toolbar's hint names the
activation of the profile the tab's page is read with (section 10).

## 8. Debug report

Each profile in the configuration carries its `name`, as the stored options
already do, and the experimental flags show the switch. Each profile's
`effectiveOptions` hold its own reader settings (section 7.1), also for a
record that still keeps them at the top level; the raw record is under
`storage`.

## 9. Tests

- `test/profiles.test.mjs`: a copy keeps its source's settings and list under
  a new id and name; the state read names each profile's language; the
  options writer names and unnames it; bad copy requests are refused; the `ja`
  profile and an erase are refused while another Japanese profile remains;
  removing the copy converts back; the switch lets lookups use any Japanese
  profile and only Multiple languages another language's; each profile starts
  from the reader settings the installation had and then keeps its own.
- `test/extension-smoke/content-activation.mjs`: a website rule gives a site
  its profile's activation and popup size, a held rule key reads as its
  profile, and an open popup keeps its profile until it closes.
- `test/setup-state.test.mjs`: an overlay's hover default reaches each profile
  that never chose a mode.
- `test/backup-profiles.test.mjs`: a backup may hold a copy's id, never another
  language's code.
- `test/chrome-languages/profiles.mjs` (`node test/run.mjs chrome-languages`):
  the section in real Chrome, from the switch to a website rule and the
  default choice, with screenshots in both palettes; the site needs no key
  under its rule and the default profile's Shift without it.
- `test/data/profiles-golden.json` gained `profiles: false` in every recorded
  result, as `test/profiles-golden-record.mjs` describes.

## 10. The toolbar

With two or more profiles a rule may pick, the toolbar button's popup shows
the profile the tab's page is read with: the first rule matching the tab's
address with no key held, at popup level 0, else the default profile. It reads
"On youtube.com", the profile's name, and **Chosen by a rule** or **Default
profile**, and the activation hint above it is that profile's. A key held on
the page, or the page's language with automatic switching, may still pick
another; the popup cannot see either. The address comes from
`chrome.tabs.query` for the active tab, which the extension's host access
already allows.

On a web page (`http` or `https`), one button for each other profile reads
**Use {name} on this site**. It writes the rules through
`hd_language_selection_write`, as Settings does (`rulesWithSiteProfile`):

- the site is the tab's host without a leading `www.`, so the rule covers its
  subdomains;
- it leaves every other profile's rule that has one Website domain condition
  and lists it, and a rule left with no site goes;
- it joins the profile's first rule with one Website domain condition, or
  gets a new rule after the others;
- when an earlier rule would still pick another profile for the page (a URL
  rule, or a rule for the parent domain), the site gets a rule of its own
  before every other rule instead.

The open page follows at once, as it does for a rule saved in Settings. The
browser's own pages and files show the profile without the buttons. One
profile, or Profiles and Multiple languages both off, shows today's toolbar.
The pressed button goes with its profile now in use, and focus moves to the
first remaining one.

Tests: `test/profiles.test.mjs` (the rules a choice writes),
`test/toolbar.test.mjs` (what the popup shows and sends) and
`test/chrome-languages/profiles.mjs` (the real popup over a page, whose
choice the page follows).
