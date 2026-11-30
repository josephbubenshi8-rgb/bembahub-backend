import fs from "node:fs";
import assert from "node:assert/strict";
import {
  pool,
  initSchema,
  findVerifiedWordMatch,
  findVerifiedWordMatches,
  findWordMatch,
  listAllDictionaryEntries,
  findTranslationMemory,
  recordTranslationMemory,
} from "../db.js";
import {
  protectDictionaryTerms,
  restoreProtectedTerms,
  validateProtectedMarkers,
  preservesVerifiedDictionaryTranslations,
} from "../translation-text.js";

// Context-preserving dictionary placeholders must survive AI translation
// exactly once and in source order, then restore the verified Bemba terms.
const protectedSample = protectDictionaryTerms("Water, water and AMENSHI!", {
  water: { translation: "Amenshi" },
  amenshi: { translation: "Amenshi" },
});
assert.equal(protectedSample.replacements.length, 3, "repeated verified words each need their own marker");
assert.equal(validateProtectedMarkers(protectedSample.text, protectedSample.markers), true);
const markerCollision = protectDictionaryTerms("⟦K1⟧ Water", {
  water: { translation: "Amenshi" },
});
assert.equal(markerCollision.markers[0], "⟦K2⟧",
  "generated placeholders must not collide with text already present in the source");
assert.equal(
  restoreProtectedTerms(protectedSample.text, protectedSample.replacements),
  "Amenshi, Amenshi and Amenshi!",
  "restoring placeholders must preserve punctuation, spaces, and repeated dictionary terms"
);
assert.equal(
  validateProtectedMarkers(protectedSample.markers.slice().reverse().join(" "), protectedSample.markers),
  false,
  "reordered placeholders must be rejected"
);
assert.equal(
  validateProtectedMarkers(protectedSample.markers.slice(1).join(" "), protectedSample.markers),
  false,
  "missing placeholders must be rejected"
);
assert.throws(
  () => restoreProtectedTerms(protectedSample.markers[0], protectedSample.replacements),
  /did not preserve every verified dictionary placeholder/,
  "incomplete provider output must never silently lose a verified word"
);

const cacheDictionary = { water: { translation: "Amenshi" } };
assert.equal(
  preservesVerifiedDictionaryTranslations(
    ["Water is clean. Water is needed."],
    "Amenshi is clean. Amenshi is needed.",
    cacheDictionary
  ),
  true,
  "a cached page is reusable when every verified translation appears in order"
);
assert.equal(
  preservesVerifiedDictionaryTranslations(
    ["Water is clean. Water is needed."],
    "Water is clean. Water is needed.",
    cacheDictionary
  ),
  false,
  "an old AI-only cache must be bypassed when it lacks verified dictionary words"
);
assert.equal(
  preservesVerifiedDictionaryTranslations(
    ["Water is clean."],
    "The Amenshiwe is clean.",
    cacheDictionary
  ),
  false,
  "a dictionary translation inside a different word must not count as a cache match"
);
assert.equal(
  preservesVerifiedDictionaryTranslations(
    ["Water then food."],
    "Ifilyo then Amenshi.",
    { water: { translation: "Amenshi" }, food: { translation: "Ifilyo" } }
  ),
  false,
  "a cached translation with different dictionary terms in a different order must be bypassed"
);


async function main() {
  await initSchema();

  const migrationFiles = fs.readdirSync("migrations").filter((name) => name.endsWith(".sql"));
  const { rows: appliedBefore } = await pool.query("SELECT COUNT(*)::int AS n FROM schema_migrations");
  assert.equal(appliedBefore[0].n, migrationFiles.length, "every migration should be recorded after first startup");

  // These rows deliberately share en/bm text but belong to different language
  // pairs. The legacy migration must not collapse valid multilingual entries.
  await pool.query(
    "INSERT INTO words (en,bm,source_lang,target_lang,status,contrib) " +
    "VALUES ($1,$2,'eng','bem','verified','migration-test'), ($1,$2,'eng','nya','verified','migration-test')",
    ["BembaHub migration safety sample", "Same translation"]
  );

  const legacyMigration = fs.readFileSync("migrations/004_dictionary_growth.sql", "utf8");
  await pool.query(legacyMigration);

  const { rows: retained } = await pool.query(
    "SELECT id, target_lang FROM words WHERE en=$1 AND bm=$2 ORDER BY target_lang",
    ["BembaHub migration safety sample", "Same translation"]
  );
  assert.deepEqual(retained.map((row) => row.target_lang), ["bem", "nya"],
    "migration 004 must retain identical text pairs from different language pairs");

  // Regression test for the read-only, paginated complete dictionary query.
  const viewerPhrase = "BembaHub admin viewer pagination regression";
  try {
    await pool.query(
      `INSERT INTO words (en,bm,source_lang,target_lang,status,contrib)
       SELECT $1 || ' ' || n, 'Icibemba viewer ' || n, 'eng', 'bem',
         CASE WHEN n % 3 = 0 THEN 'rejected'
              WHEN n % 3 = 1 THEN 'verified'
              ELSE 'unverified' END,
         'admin-dictionary-view-test'
       FROM generate_series(1,12) AS series(n)`,
      [viewerPhrase]
    );

    const firstPage = await listAllDictionaryEntries({
      page: 1, limit: 10, q: viewerPhrase, sourceLang: "eng",
      targetLang: "bem", sort: "alphabetical",
    });
    assert.equal(firstPage.total, 12, "the admin view must count all matching rows, not only verified entries");
    assert.equal(firstPage.entries.length, 10, "the admin view must return only the requested page size");
    assert.equal(firstPage.page, 1);
    assert.equal(firstPage.totalPages, 2, "twelve matching entries at ten per page must produce two pages");
    assert.deepEqual(
      [...new Set(firstPage.entries.map((row) => row.status))].sort(),
      ["rejected", "unverified", "verified"],
      "the unfiltered admin view must include every dictionary status"
    );

    const secondPage = await listAllDictionaryEntries({
      page: 2, limit: 10, q: viewerPhrase, sourceLang: "eng", targetLang: "bem",
      sort: "alphabetical",
    });
    assert.equal(secondPage.entries.length, 2, "the final page must contain the remaining entries");

    const verifiedOnly = await listAllDictionaryEntries({
      page: 1, limit: 10, q: viewerPhrase, status: "verified",
      sourceLang: "eng", targetLang: "bem",
    });
    assert.equal(verifiedOnly.total, 4, "status filters must apply to the complete dictionary search");

    const translationSearch = await listAllDictionaryEntries({
      page: 1, limit: 10, q: "Icibemba viewer 5", sourceLang: "eng", targetLang: "bem",
    });
    assert.equal(translationSearch.total, 1, "search must match the translated text as well as the source text");
  } finally {
    await pool.query("DELETE FROM words WHERE contrib='admin-dictionary-view-test'");
  }

  // Batch lookup must work for both English→Bemba and Bemba→English rows.
  try {
    await pool.query(
      "INSERT INTO words (en,bm,source_lang,target_lang,status,contrib) " +
      "VALUES ('bhtestknownalpha2026','Icibemba A','eng','bem','verified','long-translation-batch-test'), " +
      "('bhtestknownbeta2026','Icibemba B','eng','bem','verified','long-translation-batch-test'), " +
      "('bhtestbembaword2026','person','bem','eng','verified','long-translation-batch-test')"
    );
    const forward = await findVerifiedWordMatches(
      ["bhtestknownalpha2026", "unknownword", "bhtestknownbeta2026", "bhtestknownalpha2026"], "eng", "bem"
    );
    assert.equal(forward.bhtestknownalpha2026?.translation, "Icibemba A");
    assert.equal(forward.bhtestknownbeta2026?.translation, "Icibemba B");
    assert.equal(forward.unknownword, undefined);

    const reverse = await findVerifiedWordMatches(
      ["bhtestbembaword2026", "unknownbemba"], "bem", "eng"
    );
    assert.equal(reverse.bhtestbembaword2026?.translation, "person",
      "Bemba→English must use the source/target language pair, not fixed en/bm language assumptions");
    assert.equal(reverse.unknownbemba, undefined);
  } finally {
    await pool.query("DELETE FROM words WHERE contrib='long-translation-batch-test'");
  }

  // Regression test: exact verified dictionary entries must outrank stale AI
  // translation memory, and a later AI save must not overwrite that trusted value.
  const priorityPhrase = "BembaHub verified priority regression sample";
  const priorityKey = priorityPhrase.toLowerCase();
  try {
    await pool.query(
      "INSERT INTO words (en,bm,source_lang,target_lang,status,contrib) " +
      "VALUES ($1,'Verified translation','eng','bem','verified','translation-priority-test'), " +
      "($1,'Old unverified translation','eng','bem','unverified','translation-priority-test')",
      [priorityPhrase]
    );

    const verified = await findVerifiedWordMatch(priorityPhrase, "eng", "bem");
    assert.equal(verified?.translation, "Verified translation",
      "the exact verified dictionary entry should be found separately");

    const preferred = await findWordMatch(priorityPhrase, "eng", "bem");
    assert.equal(preferred?.translation, "Verified translation",
      "normal dictionary lookup should prefer the verified entry");

    const cachedOnly = await findWordMatch(priorityPhrase, "eng", "bem", { skipVerified: true });
    assert.equal(cachedOnly?.translation, "Old unverified translation",
      "skipVerified should expose only the unverified cached candidate");

    await recordTranslationMemory({
      sourceText: priorityPhrase,
      targetText: "Stale AI translation",
      sourceLang: "eng",
      targetLang: "bem",
      source: "ai",
      userId: null,
    });
    await recordTranslationMemory({
      sourceText: priorityPhrase,
      targetText: "Verified translation",
      sourceLang: "eng",
      targetLang: "bem",
      source: "dictionary",
      userId: null,
    });
    await recordTranslationMemory({
      sourceText: priorityPhrase,
      targetText: "Later AI translation",
      sourceLang: "eng",
      targetLang: "bem",
      source: "ai",
      userId: null,
    });

    const { rows: memoryCountBeforeRead } = await pool.query(
      "SELECT usage_count FROM translation_memory WHERE source_lang='eng' AND target_lang='bem' AND source_text_key=$1",
      [priorityKey]
    );
    const inspectedMemory = await findTranslationMemory(priorityPhrase, "eng", "bem", { touch: false });
    assert.equal(inspectedMemory?.usageCount, memoryCountBeforeRead[0]?.usage_count,
      "a cache inspection that may be bypassed must not increment usage");

    const memory = await findTranslationMemory(priorityPhrase, "eng", "bem");
    assert.equal(memory?.translation, "Verified translation",
      "verified dictionary output should replace stale memory and resist later AI overwrites");
    assert.equal(memory?.usageCount, memoryCountBeforeRead[0]?.usage_count + 1,
      "an accepted memory hit should increment usage exactly once");

    const { rows: storedMemory } = await pool.query(
      "SELECT target_text, source FROM translation_memory WHERE source_lang='eng' AND target_lang='bem' AND source_text_key=$1",
      [priorityKey]
    );
    assert.equal(storedMemory[0]?.target_text, "Verified translation");
    assert.equal(storedMemory[0]?.source, "dictionary");
  } finally {
    await pool.query(
      "DELETE FROM translation_memory WHERE source_lang='eng' AND target_lang='bem' AND source_text_key=$1",
      [priorityKey]
    );
    await pool.query(
      "DELETE FROM words WHERE en=$1 AND contrib='translation-priority-test'",
      [priorityPhrase]
    );
  }

  await initSchema();
  const { rows: appliedAfter } = await pool.query("SELECT COUNT(*)::int AS n FROM schema_migrations");
  assert.equal(appliedAfter[0].n, migrationFiles.length, "a second startup must not re-run or duplicate migration records");

  const { rows: retainedAfterRestart } = await pool.query(
    "SELECT target_lang FROM words WHERE en=$1 AND bm=$2 ORDER BY target_lang",
    ["BembaHub migration safety sample", "Same translation"]
  );
  assert.deepEqual(retainedAfterRestart.map((row) => row.target_lang), ["bem", "nya"],
    "multilingual rows must remain after a second startup");

  console.log("Database tests passed: first boot, multilingual deduplication safety, verified-dictionary priority, translation-memory protection, and repeat startup.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
