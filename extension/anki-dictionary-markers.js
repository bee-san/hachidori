// SPDX-License-Identifier: GPL-3.0-or-later

// The Anki markers that name one dictionary: how a title, a Display name and a
// package ID are written in one, which dictionary a marker means when a note is
// mined, and which marker Settings offers for an installed dictionary.

// Keep this sanitizer unchanged: frequency and existing title-based glossary
// marker mappings depend on its exact output.
const dictionaryMarker = name => name.replaceAll(/[_\s]/gu, "-").replaceAll(/[^\p{L}\p{N}-]/gu, "")
  .replaceAll(/-+/gu, "-").replaceAll(/^-|-$/gu, "").toLowerCase();
const normalisedDictionaryMarker = name => typeof name === "string"
  ? dictionaryMarker(name.normalize("NFKC")) : "";
const dictionaryIdMarker = id => /^[0-9a-f]{32}$/u.test(id) ? `id--${id}` : "";
export const GLOSSARY_MARKER_PREFIX = "single-glossary-";
export const FREQUENCY_MARKER_PREFIX = "single-frequency-";
export const FREQUENCY_NUMBER_MARKER_PREFIX = `${FREQUENCY_MARKER_PREFIX}number-`;
const GLOSSARY_IDENTITY_PHASES = ["legacy", "alias", "id"];
export const GLOSSARY_VARIANTS = [
  { ending: "-brief", options: { brief: true } },
  { ending: "-no-dictionary", options: { noDictionary: true } },
  { ending: "-plain", options: { plain: true } },
  { ending: "-plain-no-dictionary", options: { plain: true, noDictionary: true } },
];

export function requestedGlossaryMarkers(requestedNames) {
  const exactRequests = new Map();
  const variantRequests = new Map();
  const candidateBases = new Set();
  for (const name of requestedNames) {
    const key = name.slice(GLOSSARY_MARKER_PREFIX.length);
    exactRequests.set(key, name);
    candidateBases.add(key);
    for (const { ending, options } of GLOSSARY_VARIANTS) {
      if (!key.endsWith(ending)) continue;
      const base = key.slice(0, -ending.length);
      candidateBases.add(base);
      if (!variantRequests.has(base)) variantRequests.set(base, []);
      variantRequests.get(base).push({ name, options });
    }
  }
  const wantsId = [...candidateBases].some(key => /^id--[0-9a-f]{32}$/u.test(key));
  return { exactRequests, variantRequests, candidateBases, wantsId };
}

function glossaryDescriptors(request, wantsId) {
  const dictionaries = [...new Set(request.term.glossaries.map(glossary => glossary.dictionary))];
  const aliases = request.dictionaryAliases ?? {};
  return dictionaries.map(dictionary => ({
    dictionary,
    legacy: dictionaryMarker(dictionary),
    alias: Object.hasOwn(aliases, dictionary)
      ? normalisedDictionaryMarker(aliases[dictionary]) : "",
    id: wantsId ? dictionaryIdMarker(request.dictionaryIds?.[dictionary]) : "",
  }));
}

function claimGlossaryOwner(owners, candidateBases, key, dictionary) {
  if (!key || !candidateBases.has(key)) return;
  if (!owners.has(key)) owners.set(key, dictionary);
  else if (owners.get(key) !== dictionary) owners.set(key, null);
}

function glossaryIdentityOwners(descriptors, candidateBases) {
  const owners = new Map();
  for (const descriptor of descriptors) {
    claimGlossaryOwner(owners, candidateBases, descriptor.legacy, descriptor.dictionary);
    if (descriptor.alias !== descriptor.legacy) {
      claimGlossaryOwner(owners, candidateBases, descriptor.alias, descriptor.dictionary);
    }
  }
  return owners;
}

function glossaryIdentity(descriptor, phase, owners) {
  const key = descriptor[phase];
  return phase !== "alias" || owners.get(key) === descriptor.dictionary ? key : "";
}

function resolveGlossaryPhase(resolved, descriptors, phase, owners, exactRequests, variantRequests) {
  for (const descriptor of descriptors) {
    const key = glossaryIdentity(descriptor, phase, owners);
    const name = key ? exactRequests.get(key) : null;
    if (name && !resolved.has(name)) resolved.set(name, { dictionary: descriptor.dictionary });
  }
  // Within each namespace, all exact bases retain precedence over suffix
  // variants and dictionary order matches the former eager map.
  for (const descriptor of descriptors) {
    const key = glossaryIdentity(descriptor, phase, owners);
    for (const match of key ? variantRequests.get(key) ?? [] : []) {
      if (!resolved.has(match.name)) {
        resolved.set(match.name, { dictionary: descriptor.dictionary, ...match.options });
      }
    }
  }
}

// Which dictionary of a mining request, and which form of its definitions,
// each of the requestedGlossaryMarkers means.
export function dynamicGlossaries(request, requested) {
  const { exactRequests, variantRequests, candidateBases, wantsId } = requested;
  const descriptors = glossaryDescriptors(request, wantsId);
  const owners = glossaryIdentityOwners(descriptors, candidateBases);
  const resolved = new Map();
  // Complete the legacy namespace before considering new identities so aliases
  // and IDs cannot steal an existing title-derived suffix marker.
  for (const phase of GLOSSARY_IDENTITY_PHASES) {
    resolveGlossaryPhase(resolved, descriptors, phase, owners, exactRequests, variantRequests);
  }
  return resolved;
}

export function dynamicFrequencies(request) {
  const variants = new Map();
  for (const dictionary of request.frequencyDictionaries) {
    const key = dictionaryMarker(dictionary);
    if (!key) continue;
    variants.set(`${FREQUENCY_NUMBER_MARKER_PREFIX}${key}`, { dictionary, numeric: true });
    variants.set(`${FREQUENCY_MARKER_PREFIX}${key}`, { dictionary, numeric: false });
  }
  return variants;
}

// What a marker means when only one of the dictionaries has the word. A lookup
// can have any of them, so a marker that two of them answer would sometimes
// fill the field with the other one's text.
function markerMeanings(dictionaries, resolve) {
  const meanings = new Map();
  for (const dictionary of dictionaries) {
    for (const [name, meaning] of resolve(dictionary)) {
      if (!meanings.has(name)) meanings.set(name, []);
      meanings.get(name).push(meaning);
    }
  }
  return meanings;
}

function meansOnly(meanings, title, options) {
  return meanings?.length === 1 && meanings[0].dictionary === title
    && ["brief", "noDictionary", "plain", "numeric"].every(key => Boolean(meanings[0][key]) === Boolean(options[key]));
}

function installedGlossaryMarkers(dictionaries) {
  const forms = [{ ending: "", options: {} }, ...GLOSSARY_VARIANTS];
  const displayMarker = ({ displayName }) => `${GLOSSARY_MARKER_PREFIX}${normalisedDictionaryMarker(displayName)}`;
  const requested = requestedGlossaryMarkers(dictionaries.filter(({ displayName }) => normalisedDictionaryMarker(displayName) !== "")
    .flatMap(dictionary => forms.map(({ ending }) => `${displayMarker(dictionary)}${ending}`)));
  const meanings = markerMeanings(dictionaries, ({ title, displayName }) => dynamicGlossaries({
    term: { glossaries: [{ dictionary: title }] },
    dictionaryAliases: { [title]: displayName },
  }, requested));
  // Every variant has to be the dictionary's own too, so an ending can be added
  // to whichever marker Settings shows.
  return new Map(dictionaries.map((dictionary) => {
    const name = displayMarker(dictionary);
    const own = forms.every(({ ending, options }) => meansOnly(meanings.get(`${name}${ending}`), dictionary.title, options));
    return [dictionary.id, own ? name : `${GLOSSARY_MARKER_PREFIX}${dictionaryIdMarker(dictionary.id)}`];
  }));
}

function installedFrequencyMarkers(dictionaries) {
  const meanings = markerMeanings(dictionaries, ({ title }) => dynamicFrequencies({ frequencyDictionaries: [title] }));
  return new Map(dictionaries.map(({ id, title }) => [id, [false, true].map((numeric) => {
    const name = `${numeric ? FREQUENCY_NUMBER_MARKER_PREFIX : FREQUENCY_MARKER_PREFIX}${dictionaryMarker(title)}`;
    return meansOnly(meanings.get(name), title, { numeric }) ? name : null;
  })]));
}

const installedMarkers = new WeakMap();

// The markers Settings shows for each package of a library, by package ID. Each
// fills a field with that dictionary's text and never another's; null is one the
// package does not have.
//
// `glossary` is the Display name's marker, or else the package ID's, because a
// title's marker changes with every dated update. `frequency` and
// `frequencyNumber` are made from the title, the only frequency markers there
// are, so a title that gives none, or the same one as another's, has none.
export function installedDictionaryMarkers(dictionaries) {
  let markers = installedMarkers.get(dictionaries);
  if (!markers) {
    const glossaries = installedGlossaryMarkers(dictionaries.filter(entry => entry.termCount > 0 || entry.kanjiCount > 0));
    const frequencies = installedFrequencyMarkers(dictionaries.filter(entry => entry.frequencyCount > 0));
    markers = new Map(dictionaries.map(({ id }) => {
      const [frequency = null, frequencyNumber = null] = frequencies.get(id) ?? [];
      return [id, { glossary: glossaries.get(id) ?? null, frequency, frequencyNumber }];
    }));
    installedMarkers.set(dictionaries, markers);
  }
  return markers;
}

// Every definitions marker someone may have typed for a dictionary, so the
// marker list finds the dictionary from any of them.
export function writtenGlossaryMarkers({ id, title, displayName }) {
  return [dictionaryMarker(title), normalisedDictionaryMarker(displayName), dictionaryIdMarker(id)]
    .filter(Boolean).map(key => `${GLOSSARY_MARKER_PREFIX}${key}`);
}
