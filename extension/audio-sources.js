// SPDX-License-Identifier: GPL-3.0-or-later
// Browser-native source rules adapted from GSM PR #549's hoshidicts_audio.py
// and hoshidicts_audio_profile.py. Configuration remains global reader options.

function httpUrl(value) {
  if (typeof value !== "string" || /[\u0000-\u001f]/u.test(value)) {
    throw new Error("Audio URLs must be absolute HTTP(S) URLs.");
  }
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port === "0") {
    throw new Error("Audio URLs must use HTTP(S) without a username or password.");
  }
  if (/[{}]/u.test(url.host)) throw new Error("Audio URL placeholders cannot appear in the host.");
  return url.href;
}

function encodeValue(value) {
  return encodeURIComponent(value).replace(/[!'()*]/gu, char => `%${char.codePointAt(0).toString(16).toUpperCase()}`);
}

// `language` fills {language}: the pack's `host.audioLanguage` of the profile
// a pronunciation is for (docs/languages.md 13), Japanese's `ja` without one.
export function audioSourceUrl(template, { expression, reading }, language = "ja") {
  httpUrl(template);
  const encodedTerm = encodeValue(expression);
  const values = { term: encodedTerm, expression: encodedTerm, reading: encodeValue(reading), language: encodeValue(language) };
  return httpUrl(template.replace(/\{([^{}]*)\}/gu, (match, key) => Object.hasOwn(values, key) ? values[key] : match));
}

/**
 * The speech and URL languages of a profile's pack (docs/languages.md 13), for
 * a pronunciation request that names its profile's language; null for one
 * that names none, which keeps today's Japanese.
 * @param {string | undefined} code the profile's language
 * @returns {{ code: string, name: string, speech: string, url: string } | null}
 */
export function pronunciationLanguage(code) {
  const pack = typeof code === "string" ? globalThis.HDLanguages?.get?.(code) ?? null : null;
  return pack === null ? null : { code, name: pack.name, speech: pack.host.ttsLanguage, url: pack.host.audioLanguage };
}

// Kokoro-82M through an OpenAI-compatible speech server such as Kokoro-FastAPI
// (docker run -p 8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu). The browser
// cannot phonemize Japanese for Kokoro, so synthesis runs on that server.
export const KOKORO_SERVER_URL = "http://127.0.0.1:8880";
// Kokoro v1.0's voice for each language it speaks; the voice's first letter
// selects the server's phonemizer.
const KOKORO_VOICES = { ja: "jf_alpha", zh: "zf_xiaobei", en: "af_heart", es: "ef_dora", fr: "ff_siwis",
  hi: "hf_alpha", it: "if_sara", pt: "pf_dora" };

export function kokoroDefaultVoice(code = "ja") {
  return KOKORO_VOICES[String(code).split(/[-_]/u)[0].toLowerCase()] ?? "";
}

/**
 * The one pronunciation a Kokoro source offers. Its URL names the speech it
 * requests, so caches and Anki selections tell terms and voices apart; the
 * repository POSTs `speech` to it.
 * @param {{ type: string, url: string, voice: string }} source
 * @param {{ expression: string, reading: string }} term
 * @param {{ code: string, name: string } | null} language
 */
export function kokoroCandidate(source, term, language = null) {
  const voice = source.voice.trim() || kokoroDefaultVoice(language?.code);
  if (!voice) throw new Error(`Kokoro has no ${language.name} voice. Enter a Kokoro voice for this source in Audio Settings.`);
  const input = source.type === "kokoro-reading" ? term.reading || term.expression : term.expression;
  const base = new URL(httpUrl(source.url.trim() || KOKORO_SERVER_URL));
  const endpoint = /\/audio\/speech\/?$/u.test(base.pathname) ? base
    : new URL("v1/audio/speech", base.href.replace(/\/?(?:[?#].*)?$/u, "/"));
  endpoint.search = new URLSearchParams({ voice, input }).toString();
  return { url: httpUrl(endpoint.href), name: `Kokoro ${voice}`,
    speech: { model: "kokoro", input, voice, response_format: "mp3", stream: false } };
}

export function parseAudioSourceList(value) {
  if (value?.type !== "audioSourceList" || !Array.isArray(value.audioSources)
      || Object.keys(value).some(key => !["type", "audioSources"].includes(key))) {
    throw new Error("The audio provider returned an invalid Yomitan audioSourceList.");
  }
  return value.audioSources.map(candidate => {
    if (!candidate || typeof candidate.url !== "string" || (candidate.name !== undefined && typeof candidate.name !== "string")
        || Object.keys(candidate).some(key => !["url", "name"].includes(key))) {
      throw new Error("The audio provider returned an invalid pronunciation candidate.");
    }
    return { url: httpUrl(candidate.url), name: candidate.name ?? "" };
  });
}
