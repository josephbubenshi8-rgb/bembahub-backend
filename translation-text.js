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
