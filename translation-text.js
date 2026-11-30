// Unicode-aware tokenization and safe placeholders for dictionary-first translation.
export const WORD_TOKEN_PATTERN = /^[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*$/u;

export function tokenizeTranslationChunk(value) {
  const text = String(value ?? "");
  return text.match(/\s+|[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*|[^\s\p{L}\p{M}]+/gu) || [text];
}

// Replace exact verified source words with unique, short markers. The AI can
// translate the complete sentence around each marker without changing the
// trusted dictionary translation itself.
export function protectDictionaryTerms(value, dictionary = {}) {
  const source = String(value ?? "");
  const replacements = [];
  let sequence = 0;
  const text = tokenizeTranslationChunk(source).map((token) => {
    if (!WORD_TOKEN_PATTERN.test(token)) return token;
    const match = dictionary[String(token).toLowerCase()];
    const translation = typeof match === "string" ? match : match?.translation;
    if (!translation || !String(translation).trim()) return token;

    let marker;
    do {
      sequence += 1;
      marker = `⟦K${sequence}⟧`;
    } while (source.includes(marker) || replacements.some((item) => item.marker === marker));

    replacements.push({ marker, translation: String(translation) });
    return marker;
  }).join("");

  return { text, replacements, markers: replacements.map((item) => item.marker) };
}

// A provider must preserve each marker exactly once and in source order. Invalid
// placeholder output is rejected so the next configured provider can be tried.
export function validateProtectedMarkers(value, markers = []) {
  const text = String(value ?? "");
  let previousIndex = -1;
  for (const marker of markers) {
    if (!marker) return false;
    const index = text.indexOf(marker);
    if (index < 0 || text.indexOf(marker, index + marker.length) !== -1 || index <= previousIndex) {
      return false;
    }
    previousIndex = index;
  }
  return true;
}

export function restoreProtectedTerms(value, replacements = []) {
  const text = String(value ?? "");
  const markers = replacements.map((item) => item.marker);
  if (!validateProtectedMarkers(text, markers)) {
    throw new Error("AI translation did not preserve every verified dictionary placeholder.");
  }
  let restored = text;
  for (const item of replacements) restored = restored.replace(item.marker, item.translation);
  return restored;
}

function isUnicodeLetter(value) {
  return Boolean(value) && /[\p{L}\p{M}]/u.test(value);
}

function findWholeTermInOrder(haystack, term, fromIndex) {
  const needle = String(term || "").normalize("NFKC").toLocaleLowerCase();
  if (!needle) return -1;
  let index = haystack.indexOf(needle, fromIndex);
  while (index !== -1) {
    const before = index > 0 ? Array.from(haystack.slice(0, index)).at(-1) : "";
    const after = Array.from(haystack.slice(index + needle.length))[0] || "";
    if (!isUnicodeLetter(before) && !isUnicodeLetter(after)) return index;
    index = haystack.indexOf(needle, index + 1);
  }
  return -1;
}

// Reuse an existing full-page translation only when it already contains every
// currently verified dictionary translation in the same source order. This
// lets good cache entries stay fast without allowing newly verified words to
// be skipped by an older AI-only page translation.
export function preservesVerifiedDictionaryTranslations(sourceChunks, translatedText, dictionary = {}) {
  const required = [];
  for (const chunk of sourceChunks || []) {
    const exact = dictionary[String(chunk || "").trim().toLowerCase()];
    if (exact?.translation) {
      required.push(String(exact.translation));
      continue;
    }
    for (const token of tokenizeTranslationChunk(chunk)) {
      if (!WORD_TOKEN_PATTERN.test(token)) continue;
      const match = dictionary[String(token).toLowerCase()];
      if (match?.translation) required.push(String(match.translation));
    }
  }

  const target = String(translatedText || "").normalize("NFKC").toLocaleLowerCase();
  let cursor = 0;
  for (const term of required) {
    const index = findWholeTermInOrder(target, term, cursor);
    if (index < 0) return false;
    cursor = index + String(term).normalize("NFKC").toLocaleLowerCase().length;
  }
  return true;
}
