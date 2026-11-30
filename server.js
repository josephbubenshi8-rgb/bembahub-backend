import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import cors from "cors";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import { GoogleGenAI } from "@google/genai";
import readline from "node:readline";

import * as db from "./db.js";
import { WORD_TOKEN_PATTERN, tokenizeTranslationChunk, protectDictionaryTerms, restoreProtectedTerms, validateProtectedMarkers, preservesVerifiedDictionaryTranslations } from "./translation-text.js";
import { signToken, requireAuth, requireRole, optionalAuth, publicUser } from "./auth.js";
import { sendPasswordResetEmail } from "./mailer.js";
import { LANGUAGES, LANG_CODES, isValidLang } from "./db.js";

dotenv.config();

const app = express();
// Render sits in front of this service as a single reverse-proxy hop, so
// req.ip needs this to correctly reflect the real client IP (from
// X-Forwarded-For) rather than Render's own edge IP — otherwise every
// request looks like it comes from the same address, which would silently
// defeat every IP-based rate limit below.
app.set("trust proxy", 1);

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim());
app.use(cors({ origin: allowedOrigins.includes("*") ? true : allowedOrigins }));
app.use(express.json({ limit: "12mb" }));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const FRONTEND_URL = process.env.FRONTEND_URL || "https://bemba-hub-jfk5.onrender.com";

function asyncRoute(fn) {
  return (req, res) => fn(req, res).catch((err) => {
    console.error(err);
    res.status(500).json({ error: "Server unavailable. Please try again shortly." });
  });
}

// Minimal in-memory rate limiter for contribution-style endpoints (report,
// suggest). Resets on restart and is per-instance only — acceptable for a
// single Render web service; note this in docs if you ever scale to >1
// instance, since it would need a shared store (e.g. Redis) at that point.
const rateBuckets = new Map();
function rateLimit(key, max, windowMs) {
  return (req, res, next) => {
    const id = `${key}:${req.user ? req.user.id : req.ip}`;
    const now = Date.now();
    const bucket = (rateBuckets.get(id) || []).filter((t) => now - t < windowMs);
    if (bucket.length >= max) return res.status(429).json({ error: "Too many requests. Please slow down and try again shortly." });
    bucket.push(now);
    rateBuckets.set(id, bucket);
    next();
  };
}

// ── Gemini quota-cooldown protection ──
// In-memory only, same documented single-instance scope as the rate limiter
// above. While a cooldown is active, BembaHub NEVER sends another request to
// Gemini — every caller gets the cached remaining-time instantly instead.
let geminiCooldownUntil = 0; // epoch ms; 0 = no active cooldown
let geminiCooldownReason = null; // "quota" | "overload" — which message to send while active

class QuotaExceededError extends Error {
  constructor(retryAfterSeconds, reason = "quota") {
    super("AI_UNAVAILABLE");
    this.retryAfterSeconds = retryAfterSeconds;
    this.reason = reason;
  }
}

// Google's SDK throws an Error whose .message is the raw API error JSON, e.g.
// `ApiError: {"error":{...,"details":[...,{"@type":".../RetryInfo","retryDelay":"56s"}]}}`
// (see the production logs — this is exactly the shape observed there).
function parseRetryDelaySeconds(err) {
  try {
    const raw = typeof err.message === "string" ? err.message.replace(/^ApiError:\s*/, "") : "";
    const parsed = JSON.parse(raw);
    const details = parsed?.error?.details || [];
    const retryInfo = details.find((d) => typeof d["@type"] === "string" && d["@type"].includes("RetryInfo"));
    const secs = retryInfo?.retryDelay ? parseFloat(retryInfo.retryDelay) : NaN;
    if (!Number.isNaN(secs) && secs > 0) return Math.ceil(secs);
  } catch (_) { /* fall through to default below */ }
  return 30; // Google didn't tell us — a conservative default, never 0
}

function isQuotaError(err) {
  const msg = typeof err.message === "string" ? err.message : "";
  return err.status === 429 || err.code === 429 || /RESOURCE_EXHAUSTED|"code"\s*:\s*429/.test(msg);
}

// Distinct from quota exhaustion: Google's own infrastructure temporarily
// overloaded ("high demand"), unrelated to your usage. Confirmed from real
// production logs — repeated identical requests every few seconds during an
// overload window, each one a wasted round trip, since nothing previously
// paused between attempts. Google provides no retryDelay for this case (it's
// not a quota response), so a short fixed cooldown is used instead — long
// enough to stop hammering an already-struggling endpoint, short enough that
// a real user isn't stuck waiting on what's usually a brief spike.
function isOverloadError(err) {
  const msg = typeof err.message === "string" ? err.message : "";
  return err.status === 503 || err.code === 503 || /UNAVAILABLE|"code"\s*:\s*503/.test(msg);
}
const OVERLOAD_COOLDOWN_SECONDS = 6;

// Every Gemini call in this file goes through here. `label` is for logging
// only — never includes user text content, just language pair / char count,
// so logs stay useful without capturing what people actually translated.
async function callGemini(fn, label) {
  const now = Date.now();
  if (now < geminiCooldownUntil) {
    const remaining = Math.ceil((geminiCooldownUntil - now) / 1000);
    console.log(`[GEMINI_COOLDOWN_ACTIVE] ${label} — blocked (${geminiCooldownReason}), ${remaining}s remaining, no request sent`);
    throw new QuotaExceededError(remaining, geminiCooldownReason);
  }
  console.log(`[GEMINI_REQUEST] ${label}`);
  try {
    const result = await fn();
    console.log(`[GEMINI_SUCCESS] ${label}`);
    return result;
  } catch (e) {
    if (isQuotaError(e)) {
      const secs = parseRetryDelaySeconds(e);
      geminiCooldownUntil = Date.now() + secs * 1000;
      geminiCooldownReason = "quota";
      console.log(`[GEMINI_QUOTA_EXCEEDED] ${label} — cooldown started, ${secs}s`);
      throw new QuotaExceededError(secs, "quota");
    }
    if (isOverloadError(e)) {
      geminiCooldownUntil = Date.now() + OVERLOAD_COOLDOWN_SECONDS * 1000;
      geminiCooldownReason = "overload";
      console.log(`[GEMINI_OVERLOADED] ${label} — cooldown started, ${OVERLOAD_COOLDOWN_SECONDS}s`);
      throw new QuotaExceededError(OVERLOAD_COOLDOWN_SECONDS, "overload");
    }
    throw e; // some other, unrecognized error — no cooldown, just propagates
  }
}

function sendQuotaResponse(res, err) {
  const message = err.reason === "overload"
    ? "AI translation is temporarily busy due to high demand."
    : "AI translation is temporarily unavailable. Your dictionary translations are still available.";
  res.status(503).json({
    error: err.reason === "overload" ? "AI_OVERLOADED" : "AI_QUOTA_EXCEEDED",
    message,
    retryAfterSeconds: err.retryAfterSeconds,
  });
}

/* ══════════════════════════════════════════
   HEALTH
══════════════════════════════════════════ */
app.get("/", (req, res) => res.json({ status: "BembaHub Backend is running!" }));

/* ══════════════════════════════════════════
   AUTH
══════════════════════════════════════════ */
app.post("/auth/register", rateLimit("register", 10, 60 * 60_000), asyncRoute(async (req, res) => {
  const { name, password, role } = req.body || {};
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const cleanName = typeof name === "string" ? name.trim() : "";
  if (!cleanName || !email || !password) return res.status(400).json({ error: "name, email and password are required." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Please provide a valid email address." });
  if (await db.getUserByEmail(email)) return res.status(409).json({ error: "Email already registered." });
  const allowedRoles = ["visitor", "translator"];
  const finalRole = allowedRoles.includes(role) ? role : "visitor";
  const passHash = bcrypt.hashSync(password, 10);
  const user = await db.createUser({ name: cleanName, email, passHash, role: finalRole });
  await db.logActivity(`${user.name} registered as ${user.role}`, "gold");
  await db.createNotification(user.id, `Welcome to BembaHub, ${user.name}! Start by browsing the dictionary or trying a translation.`, "info");
  res.status(201).json({ token: signToken(user), user: publicUser(user) });
}));

app.post("/auth/login", rateLimit("login", 10, 15 * 60_000), asyncRoute(async (req, res) => {
  const { password } = req.body || {};
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const user = await db.getUserByEmail(email);
  if (!user || !user.pass_hash || !bcrypt.compareSync(password || "", user.pass_hash)) {
    return res.status(401).json({ error: "Invalid email or password." });
  }
  if (user.status === "suspended") return res.status(403).json({ error: "Account suspended. Contact admin." });
  await db.logActivity(`${user.name} signed in`, "green");
  res.json({ token: signToken(user), user: publicUser(user) });
}));

app.post("/auth/guest", asyncRoute(async (req, res) => {
  const guest = await db.getOrCreateGuestUser();
  res.json({ token: signToken(guest), user: publicUser(guest) });
}));

app.get("/auth/me", requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

app.put("/auth/me", requireAuth, asyncRoute(async (req, res) => {
  const { name } = req.body || {};
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const cleanName = typeof name === "string" ? name.trim() : "";
  if (!cleanName || !email) return res.status(400).json({ error: "name and email are required." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Please provide a valid email address." });
  const existing = await db.getUserByEmail(email);
  if (existing && existing.id !== req.user.id) return res.status(409).json({ error: "That email address is already in use." });
  const user = await db.updateUserProfile(req.user.id, { name: cleanName, email });
  res.json({ user: publicUser(user) });
}));

app.put("/auth/theme", requireAuth, asyncRoute(async (req, res) => {
  const { theme } = req.body || {};
  if (!["light", "dark"].includes(theme)) return res.status(400).json({ error: "theme must be 'light' or 'dark'." });
  const user = await db.updateUserTheme(req.user.id, theme);
  res.json({ user: publicUser(user) });
}));
app.put("/auth/password", requireAuth, asyncRoute(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || newPassword.length < 6) return res.status(400).json({ error: "New password must be at least 6 characters." });
  if (req.user.pass_hash && !bcrypt.compareSync(currentPassword || "", req.user.pass_hash)) {
    return res.status(401).json({ error: "Current password is incorrect." });
  }
  await db.updateUserPassword(req.user.id, bcrypt.hashSync(newPassword, 10));
  res.json({ success: true });
}));

app.post("/auth/forgot-password", rateLimit("forgot-password", 5, 60 * 60_000), asyncRoute(async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const user = email ? await db.getUserByEmail(email) : null;
  if (user) {
    const token = await db.createPasswordReset(user.id);
    const resetUrl = `${FRONTEND_URL}/?resetToken=${token}`;
    const result = await sendPasswordResetEmail(user.email, resetUrl);
    if (!result.delivered && result.devLink) {
      return res.json({ success: true, devLink: result.devLink });
    }
  }
  res.json({ success: true, message: "If that email is registered, a reset link has been sent." });
}));

app.post("/auth/reset-password", asyncRoute(async (req, res) => {
  const { token, newPassword } = req.body || {};
  if (!token || !newPassword || newPassword.length < 6) {
    return res.status(400).json({ error: "A valid token and a password of at least 6 characters are required." });
  }
  const reset = await db.consumePasswordReset(token);
  if (!reset) return res.status(400).json({ error: "This reset link is invalid or has expired." });
  await db.updateUserPassword(reset.user_id, bcrypt.hashSync(newPassword, 10));
  res.json({ success: true });
}));

/* ══════════════════════════════════════════
   TRANSLATE — supports all 8 languages (English + 7 Zambian languages).
   Backward compatible with the original {text, direction:'en-bm'|'bm-en'}
   shape; new callers should send {text, sourceLang, targetLang}.
══════════════════════════════════════════ */
const LONG_TRANSLATION_CHARS = 6500;
// Keep each AI request comfortably below provider output-token and timeout limits.
// The 6500-character threshold still decides when page mode is used; this
// smaller size is only the per-request chunk limit for long documents.
const LONG_TRANSLATION_CHUNK_CHARS = 2500;
const GEMINI_RETRY_DELAYS_MS = [7000, 14000, 28000];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function splitTranslationText(text, maxChars = LONG_TRANSLATION_CHARS) {
  const normalized = String(text || "").replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return [normalized];

  const paragraphs = normalized.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let current = "";

  const pushCurrent = () => {
    if (current) {
      chunks.push(current);
      current = "";
    }
  };

  const addWordsWithinLimit = (textPart, separator = " ") => {
    const words = textPart.split(/\s+/).filter(Boolean);
    for (const word of words) {
      if (word.length > maxChars) {
        pushCurrent();
        for (let i = 0; i < word.length; i += maxChars) {
          chunks.push(word.slice(i, i + maxChars));
        }
        continue;
      }
      const next = current ? current + separator + word : word;
      if (next.length > maxChars && current) {
        pushCurrent();
        current = word;
      } else {
        current = next;
      }
    }
  };

  const addPart = (part) => {
    if (!part) return;

    if (part.length > maxChars) {
      const sentences = part.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [part];
      for (const sentence of sentences) {
        const cleanSentence = sentence.trim();
        if (!cleanSentence) continue;

        const separator = current ? " " : "";
        if ((current + separator + cleanSentence).length <= maxChars) {
          current += separator + cleanSentence;
          continue;
        }

        pushCurrent();
        if (cleanSentence.length <= maxChars) {
          current = cleanSentence;
        } else {
          addWordsWithinLimit(cleanSentence);
        }
      }
      return;
    }

    const next = current ? current + "\n\n" + part : part;
    if (next.length > maxChars && current) {
      pushCurrent();
      current = part;
    } else {
      current = next;
    }
  };

  for (const paragraph of paragraphs) addPart(paragraph);
  pushCurrent();

  return chunks.length ? chunks : [normalized];
}

/**
 * Guard against provider/cache corruption such as a single word repeated
 * throughout an otherwise normal translation. This is a quality guard, not
 * a claim that valid translations can be automatically judged for accuracy.
 */
function hasSevereRepetition(sourceText, translatedText) {
  const tokenize = (value) => String(value || "").toLowerCase()
    .normalize("NFKC")
    .match(/[\p{L}\p{N}’'-]+/gu) || [];
  const sourceTokens = tokenize(sourceText);
  const targetTokens = tokenize(translatedText);
  if (targetTokens.length < 12) return false;

  const counts = new Map();
  for (const token of targetTokens) counts.set(token, (counts.get(token) || 0) + 1);
  const sourceCounts = new Map();
  for (const token of sourceTokens) sourceCounts.set(token, (sourceCounts.get(token) || 0) + 1);

  // Catch a single token dominating the output, unless that repetition is
  // already present in the source text.
  for (const [token, count] of counts) {
    if (count >= 8 && count / targetTokens.length >= 0.2 &&
        (sourceCounts.get(token) || 0) < Math.max(3, Math.floor(count / 2))) {
      return true;
    }
  }

  // Some corrupt translations repeat a short phrase rather than one word
  // (for example, the same 4–5 word phrase dozens of times in a long page).
  // Compare n-gram frequencies against the source so legitimate source
  // repetition is less likely to trigger the guard.
  for (const size of [5, 4]) {
    if (targetTokens.length < size * 3) continue;
    const targetPhrases = new Map();
    const sourcePhrases = new Map();
    const countPhrases = (tokens, map) => {
      for (let i = 0; i <= tokens.length - size; i++) {
        const phrase = tokens.slice(i, i + size).join(" ");
        map.set(phrase, (map.get(phrase) || 0) + 1);
      }
    };
    countPhrases(targetTokens, targetPhrases);
    countPhrases(sourceTokens, sourcePhrases);
    // Keep phrase detection conservative to reduce false positives in
    // naturally repetitive religious, legal, or instructional writing.
    const minRepeats = size === 5 ? 6 : 8;
    for (const [phrase, count] of targetPhrases) {
      const sourceCount = sourcePhrases.get(phrase) || 0;
      if (count >= minRepeats && sourceCount < Math.max(2, Math.floor(count / 2))) return true;
    }
  }
  return false;
}

function requireUsableTranslation(sourceText, translatedText, provider) {
  const clean = String(translatedText || '').trim();
  if (!clean) throw new Error(provider + ' returned an empty translation.');
  const normalizeForComparison = (value) => String(value || '').normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, ' ').trim();
  const sourceNormalized = normalizeForComparison(sourceText);
  const targetNormalized = normalizeForComparison(clean);
  // Exact source copies are not valid translations across different language
  // codes. Keep a small allowance for single-word names/cognates, but reject
  // unchanged phrases too; the previous long-text-only check let short English
  // sentences be returned as successful English-to-Bemba translations.
  const sourceWordCount = sourceNormalized ? sourceNormalized.split(/\s+/u).length : 0;
  if (sourceNormalized === targetNormalized &&
      (sourceNormalized.length >= 12 || sourceWordCount >= 3)) {
    console.warn('[TRANSLATION_QUALITY_REJECTED] provider=' + provider + '; output identical to source');
    throw new Error(provider + ' returned the source text without translating it.');
  }
  const tokenize = (value) => String(value || '').toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}’'-]+/gu) || [];
  const sourceTokens = tokenize(sourceText);
  const targetSet = new Set(tokenize(clean));
  if (sourceTokens.length >= 100) {
    const meaningful = sourceTokens.filter((token) => token.length >= 4);
    if (meaningful.length >= 60) {
      const matched = meaningful.filter((token) => targetSet.has(token)).length;
      if (matched / meaningful.length >= 0.88) {
        console.warn('[TRANSLATION_QUALITY_REJECTED] provider=' + provider + '; long output closely matches source');
        throw new Error(provider + ' returned text that appears not to have been translated.');
      }
    }
  }
  if (hasSevereRepetition(sourceText, clean)) {
    console.warn('[TRANSLATION_QUALITY_REJECTED] provider=' + provider + '; severe repeated-token output detected');
    throw new Error(provider + ' returned a suspiciously repetitive translation.');
  }
  return clean;
}
async function callGroqTranslation(text, sourceName, targetName, label, extraInstruction = "") {
  if (!process.env.GROQ_API_KEY) throw new Error("Groq backup provider is not configured.");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
        temperature: 0.7,
        reasoning_effort: "low",
        messages: [
          {
            role: "system",
            content: `You are a careful translator for BembaHub. Translate the complete input from ${sourceName} into fluent, natural ${targetName} as used in Zambia. This is translation, not summarization or commentary. Preserve every idea and sentence in the original order; do not omit, invent, repeat, or pad content. Keep names, dates, numbers, Bible book names, chapter-and-verse references, quotations, headings, lists, and paragraph breaks faithful to the source. Translate ordinary prose rather than leaving English sentences unchanged. Keep proper names and references intact when appropriate. When translating into Bemba, use standard written Northern Province Icibemba, especially the variety associated with Kasama and nearby Mungwi. Do not substitute Nyanja or mix languages; prefer established natural Bemba wording. For other target languages, use their standard written form. If a phrase is genuinely ambiguous, choose the most contextually faithful wording rather than fabricating details. Return only the translated text, with no preface, labels, notes, or explanation.${extraInstruction}`,
          },
          { role: "user", content: text },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      // Never log provider response bodies or user translation text.
      throw new Error(`Groq provider returned HTTP ${response.status}`);
    }
    const data = await response.json();
    const translation = data?.choices?.[0]?.message?.content?.trim();
    if (!translation) throw new Error("Groq returned an empty translation.");
    console.log(`[GROQ_TRANSLATION_SUCCESS] ${label}`);
    return translation;
  } finally {
    clearTimeout(timeout);
  }
}

async function callOpenRouterTranslation(text, sourceName, targetName, label, extraInstruction = "") {
  if (!process.env.OPENROUTER_API_KEY) throw new Error("OpenRouter backup provider is not configured.");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": process.env.FRONTEND_URL || "https://bemba-hub-jfk5.onrender.com",
        "X-OpenRouter-Title": "BembaHub",
      },
      body: JSON.stringify({
        model: process.env.OPENROUTER_MODEL || "openrouter/free",
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content: `You are a careful translator for BembaHub. Translate the complete input from ${sourceName} into fluent, natural ${targetName} as used in Zambia. This is translation, not summarization or commentary. Preserve every idea and sentence in the original order; do not omit, invent, repeat, or pad content. Keep names, dates, numbers, Bible book names, chapter-and-verse references, quotations, headings, lists, and paragraph breaks faithful to the source. Translate ordinary prose rather than leaving English sentences unchanged. Keep proper names and references intact when appropriate. When translating into Bemba, use standard written Northern Province Icibemba, especially the variety associated with Kasama and nearby Mungwi. Do not substitute Nyanja or mix languages; prefer established natural Bemba wording. For other target languages, use their standard written form. If a phrase is genuinely ambiguous, choose the most contextually faithful wording rather than fabricating details. Return only the translated text, with no preface, labels, notes, or explanation.${extraInstruction}`,
          },
          { role: "user", content: text },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      // Never log provider response bodies or user translation text.
      throw new Error(`OpenRouter provider returned HTTP ${response.status}`);
    }
    const data = await response.json();
    const translation = data?.choices?.[0]?.message?.content?.trim();
    if (!translation) throw new Error("OpenRouter returned an empty translation.");
    console.log(`[OPENROUTER_TRANSLATION_SUCCESS] ${label} model=${data?.model || "unknown"}`);
    return translation;
  } finally {
    clearTimeout(timeout);
  }
}

async function callMistralTranslation(text, sourceName, targetName, label, extraInstruction = "") {
  if (!process.env.MISTRAL_API_KEY) throw new Error("Mistral backup provider is not configured.");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetch("https://api.mistral.ai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.MISTRAL_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.MISTRAL_MODEL || "mistral-small-latest",
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content: `You are a careful translator for BembaHub. Translate the complete input from ${sourceName} into fluent, natural ${targetName} as used in Zambia. This is translation, not summarization or commentary. Preserve every idea and sentence in the original order; do not omit, invent, repeat, or pad content. Keep names, dates, numbers, Bible book names, chapter-and-verse references, quotations, headings, lists, and paragraph breaks faithful to the source. Translate ordinary prose rather than leaving English sentences unchanged. Keep proper names and references intact when appropriate. When translating into Bemba, use standard written Northern Province Icibemba, especially the variety associated with Kasama and nearby Mungwi. Do not substitute Nyanja or mix languages; prefer established natural Bemba wording. For other target languages, use their standard written form. If a phrase is genuinely ambiguous, choose the most contextually faithful wording rather than fabricating details. Return only the translated text, with no preface, labels, notes, or explanation.${extraInstruction}`,
          },
          { role: "user", content: text },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      // Never log provider response bodies or user translation text.
      throw new Error(`Mistral provider returned HTTP ${response.status}`);
    }
    const data = await response.json();
    const translation = data?.choices?.[0]?.message?.content?.trim();
    if (!translation) throw new Error("Mistral returned an empty translation.");
    console.log(`[MISTRAL_TRANSLATION_SUCCESS] ${label} model=${data?.model || "unknown"}`);
    return translation;
  } finally {
    clearTimeout(timeout);
  }
}

async function callHuggingFaceTranslation(text, sourceName, targetName, label, extraInstruction = "") {
  if (!process.env.HF_TOKEN) throw new Error("Hugging Face Inference Providers backup is not configured.");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetch("https://router.huggingface.co/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.HF_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.HF_MODEL || "openai/gpt-oss-120b:fastest",
        temperature: 0.2,
        max_tokens: 2048,
        messages: [
          {
            role: "system",
            content: `You are a careful translator for BembaHub. Translate the complete input from ${sourceName} into fluent, natural ${targetName} as used in Zambia. This is translation, not summarization or commentary. Preserve every idea and sentence in the original order; do not omit, invent, repeat, or pad content. Keep names, dates, numbers, Bible book names, chapter-and-verse references, quotations, headings, lists, and paragraph breaks faithful to the source. Translate ordinary prose rather than leaving English sentences unchanged. Keep proper names and references intact when appropriate. When translating into Bemba, use standard written Northern Province Icibemba, especially the variety associated with Kasama and nearby Mungwi. Do not substitute Nyanja or mix languages; prefer established natural Bemba wording. For other target languages, use their standard written form. If a phrase is genuinely ambiguous, choose the most contextually faithful wording rather than fabricating details. Return only the translated text, with no preface, labels, notes, or explanation.${extraInstruction}`,
          },
          { role: "user", content: text },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      // Never log provider response bodies or user translation text.
      throw new Error(`Hugging Face Inference Providers returned HTTP ${response.status}`);
    }
    const data = await response.json();
    const translation = data?.choices?.[0]?.message?.content?.trim();
    if (!translation) throw new Error("Hugging Face Inference Providers returned an empty translation.");
    console.log(`[HUGGINGFACE_TRANSLATION_SUCCESS] ${label} model=${data?.model || "unknown"}`);
    return translation;
  } finally {
    clearTimeout(timeout);
  }
}

async function callCloudflareWorkersAITranslation(text, sourceName, targetName, label, extraInstruction = "") {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !apiToken) throw new Error("Cloudflare Workers AI backup is not configured.");

  const model = process.env.CLOUDFLARE_AI_MODEL || "@cf/meta/llama-3.1-8b-instruct";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model.split("/").map(encodeURIComponent).join("/")}`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        prompt: `Translate the following text from ${sourceName} into natural ${targetName}. Preserve meaning, names, tone, and paragraph breaks. Return only the translation, with no explanation.${extraInstruction}\n\n${text}`,
        max_tokens: 2048,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      // Never log provider response bodies or user translation text.
      throw new Error(`Cloudflare Workers AI returned HTTP ${response.status}`);
    }
    const data = await response.json();
    const translation = data?.result?.response?.trim();
    if (!data?.success || !translation) {
      throw new Error("Cloudflare Workers AI returned an empty or unsuccessful response.");
    }
    console.log(`[CLOUDFLARE_AI_TRANSLATION_SUCCESS] ${label} model=${model}`);
    return translation;
  } finally {
    clearTimeout(timeout);
  }
}

const AI_PROVIDER_ORDER = ["gemini", "groq", "openrouter", "mistral", "huggingface", "cloudflare"];
let preferredAIProvider = ["auto", ...AI_PROVIDER_ORDER].includes(process.env.AI_PRIMARY_PROVIDER)
  ? (process.env.AI_PRIMARY_PROVIDER || "auto")
  : "auto";

function isAIProviderConfigured(provider) {
  switch (provider) {
    case "gemini": return Boolean(process.env.GEMINI_API_KEY);
    case "groq": return Boolean(process.env.GROQ_API_KEY);
    case "openrouter": return Boolean(process.env.OPENROUTER_API_KEY);
    case "mistral": return Boolean(process.env.MISTRAL_API_KEY);
    case "huggingface": return Boolean(process.env.HF_TOKEN);
    case "cloudflare": return Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN);
    default: return false;
  }
}

async function readPreferredAIProvider() {
  try {
    const { rows } = await db.pool.query("SELECT value FROM app_settings WHERE key = $1", ["ai_primary_provider"]);
    const value = rows[0]?.value;
    if (["auto", ...AI_PROVIDER_ORDER].includes(value)) preferredAIProvider = value;
  } catch (err) {
    console.warn("[AI_PROVIDER_SETTING_READ_FAILED] Using current provider preference.");
  }
  return preferredAIProvider;
}

async function callSelectedAIProvider(provider, text, srcLang, tgtLang, label, prompt, extraInstruction = "") {
  const srcName = LANGUAGES[srcLang], tgtName = LANGUAGES[tgtLang];
  switch (provider) {
    case "gemini": {
      const response = await callGemini(
        () => ai.models.generateContent({ model: "gemini-flash-latest", contents: prompt }),
        label
      );
      return requireUsableTranslation(text, response.text, "Gemini");
    }
    case "groq":
      return requireUsableTranslation(text, await callGroqTranslation(text, srcName, tgtName, label, extraInstruction), "Groq");
    case "openrouter":
      return requireUsableTranslation(text, await callOpenRouterTranslation(text, srcName, tgtName, label, extraInstruction), "OpenRouter");
    case "mistral":
      return requireUsableTranslation(text, await callMistralTranslation(text, srcName, tgtName, label, extraInstruction), "Mistral");
    case "huggingface":
      return requireUsableTranslation(text, await callHuggingFaceTranslation(text, srcName, tgtName, label, extraInstruction), "Hugging Face");
    case "cloudflare":
      return requireUsableTranslation(text, await callCloudflareWorkersAITranslation(text, srcName, tgtName, label, extraInstruction), "Cloudflare Workers AI");
    default:
      throw new Error("Unknown AI translation provider.");
  }
}

async function aiTranslate(text, srcLang, tgtLang, options = {}) {
  const srcName = LANGUAGES[srcLang], tgtName = LANGUAGES[tgtLang];
  const protectedMarkers = Array.isArray(options.protectedMarkers) ? options.protectedMarkers : [];
  const placeholderInstruction = protectedMarkers.length
    ? ` IMPORTANT: The source contains protected dictionary placeholders: ${protectedMarkers.join(", ")}. Copy every placeholder exactly once, unchanged, and in the original order. Do not translate, remove, duplicate, or move any placeholder.`
    : "";
  const dialectInstruction = tgtLang === "bem" ? " Translate into natural, standard written Northern Province Icibemba, especially usage associated with Kasama and Mungwi. Preserve every meaning unit from the source, including who does what, tense, time, destination, reason, need, and purpose. Use established Icibemba grammar and vocabulary, not word-for-word English structure. Never substitute Nyanja or mix languages. Do not invent words, add details, omit meaning, repeat phrases, or produce circular/meaningless wording. Silently check the result for completeness, natural phrasing, repetition, and faithfulness before answering. If uncertain about a phrase, choose the clearest natural Icibemba wording rather than fabricating one." : "";
  const prompt = `Translate the following ${srcName} text into natural ${tgtName}.${dialectInstruction}${placeholderInstruction} Preserve paragraph breaks. Return only the translation, nothing else. Do not include explanations, labels, confidence claims, or the source text unless explicitly requested.\n\n${text}`;
  const label = `${srcLang}->${tgtLang} (${text.length} chars)`;
  const selected = await readPreferredAIProvider();
  const order = selected === "auto"
    ? AI_PROVIDER_ORDER
    : [selected, ...AI_PROVIDER_ORDER.filter((provider) => provider !== selected)];
  const configured = order.filter(isAIProviderConfigured);
  if (!configured.length) throw new Error("No AI translation provider is configured. Add at least one provider API key in Render environment settings.");

  let lastError = null;
  for (let index = 0; index < configured.length; index++) {
    const provider = configured[index];
    const providerStartedAt = Date.now();
    try {
      const translation = await callSelectedAIProvider(
        provider, text, srcLang, tgtLang, label, prompt,
        `${dialectInstruction}${placeholderInstruction}`
      );
      if (protectedMarkers.length && !validateProtectedMarkers(translation, protectedMarkers)) {
        throw new Error("Provider did not preserve all verified dictionary placeholders.");
      }
      console.log(`[AI_PROVIDER_SUCCESS] provider=${provider} duration_ms=${Date.now() - providerStartedAt} ${label}`);
      return translation;
    } catch (err) {
      lastError = err;
      console.warn(`[AI_PROVIDER_FAILED] provider=${provider} duration_ms=${Date.now() - providerStartedAt} ${label}: ${err.message}`);
    }
  }
  console.error(`[AI_FAILOVER_FAILED] configured providers exhausted for ${srcLang}->${tgtLang}`);
  throw lastError || new Error("All configured AI providers failed.");
}

async function translateLongText(text, sourceLang, targetLang) {
  const chunks = splitTranslationText(text, LONG_TRANSLATION_CHUNK_CHARS);
  if (chunks.length === 1) return null;

  console.log(`[LONG_TRANSLATION_START] ${sourceLang}->${targetLang} chunks=${chunks.length} chars=${text.length}`);

  // Fetch all exact verified words and exact section phrases in one bounded
  // database round-trip. This also tells us whether an old full-page AI cache
  // must be bypassed to honour newly verified dictionary entries.
  const lookupTexts = chunks.flatMap((chunk) => [
    chunk.trim(),
    ...tokenizeTranslationChunk(chunk).filter((token) => WORD_TOKEN_PATTERN.test(token)),
  ]);
  const dictionary = await db.findVerifiedWordMatches(lookupTexts, sourceLang, targetLang);
  const hasVerifiedMatches = Object.keys(dictionary).length > 0;

  const pageMemoryHit = await db.findTranslationMemory(text, sourceLang, targetLang, { touch: false });
  if (pageMemoryHit?.translation) {
    try {
      requireUsableTranslation(text, pageMemoryHit.translation, "saved long-page translation memory");
      const dictionarySafe = !hasVerifiedMatches ||
        preservesVerifiedDictionaryTranslations(chunks, pageMemoryHit.translation, dictionary);
      if (dictionarySafe) {
        console.log(`[LONG_TRANSLATION_PAGE_MEMORY_HIT] ${sourceLang}->${targetLang} dictionary_matches=${Object.keys(dictionary).length}`);
        return { translation: pageMemoryHit.translation, source: "memory" };
      }
      console.log(`[LONG_TRANSLATION_PAGE_MEMORY_BYPASSED] newly verified dictionary terms were missing`);
    } catch (qualityError) {
      console.warn(`[LONG_TRANSLATION_PAGE_MEMORY_REJECTED] ${sourceLang}->${targetLang}; suspicious saved output ignored`);
      // Preserve the saved translation-memory row; bypass it for this request only.
    }
  }

  const translated = [];
  let usedAI = false;
  let usedDictionary = false;
  let usedMemory = false;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const exactChunkHit = dictionary[String(chunk).trim().toLowerCase()];
    if (exactChunkHit?.translation) {
      try {
        requireUsableTranslation(chunk, exactChunkHit.translation, "verified dictionary long-page section");
        translated.push(exactChunkHit.translation);
        usedDictionary = true;
        db.recordTranslationMemory({
          sourceText: chunk,
          targetText: exactChunkHit.translation,
          sourceLang,
          targetLang,
          source: "dictionary",
          userId: null,
        }).catch((e) => console.error("[long-translation-dictionary-memory-save]", e));
        console.log(`[LONG_TRANSLATION_VERIFIED_SECTION_HIT] ${i + 1}/${chunks.length}`);
        continue;
      } catch (qualityError) {
        console.warn(`[LONG_TRANSLATION_DICTIONARY_QUALITY_REJECTED] ${sourceLang}->${targetLang}; chunk=${i + 1}/${chunks.length}`);
      }
    }

    // Protect every exact verified word, but send the entire surrounding
    // sentence/section to AI so it can preserve grammar and meaning.
    const sourceWordCount = tokenizeTranslationChunk(chunk)
      .filter((token) => WORD_TOKEN_PATTERN.test(token)).length;
    const protectedChunk = protectDictionaryTerms(chunk, dictionary);
    let translatedChunk = "";

    if (protectedChunk.replacements.length && protectedChunk.replacements.length === sourceWordCount) {
      // Every word in this section is verified. Restore the dictionary values
      // directly; do not spend an AI request on text with no untranslated words.
      translatedChunk = restoreProtectedTerms(protectedChunk.text, protectedChunk.replacements);
      usedDictionary = true;
      console.log(`[LONG_TRANSLATION_ALL_WORDS_FROM_DICTIONARY] ${sourceLang}->${targetLang} hits=${protectedChunk.replacements.length}`);
      db.recordTranslationMemory({
        sourceText: chunk,
        targetText: translatedChunk,
        sourceLang,
        targetLang,
        source: "dictionary",
        userId: null,
      }).catch((e) => console.error("[long-translation-dictionary-memory-save]", e));
    } else if (protectedChunk.replacements.length) {
      // Mixed sections go to AI as complete context, with trusted terms locked.
      const aiOutput = await aiTranslate(protectedChunk.text, sourceLang, targetLang, {
        protectedMarkers: protectedChunk.markers,
      });
      translatedChunk = restoreProtectedTerms(aiOutput, protectedChunk.replacements);
      usedAI = true;
      usedDictionary = true;
      console.log(`[LONG_TRANSLATION_VERIFIED_WORDS_PROTECTED] ${sourceLang}->${targetLang} hits=${protectedChunk.replacements.length}`);
      db.recordTranslationMemory({
        sourceText: chunk,
        targetText: translatedChunk,
        sourceLang,
        targetLang,
        source: "ai_long_section",
        userId: null,
      }).catch((e) => console.error("[long-translation-memory-save]", e));
    } else {
      // Reuse saved section translations only when no verified word in this
      // section needs protection. A cache hit must not bypass dictionary data.
      const memoryHit = await db.findTranslationMemory(chunk, sourceLang, targetLang);
      if (memoryHit?.translation) {
        try {
          requireUsableTranslation(chunk, memoryHit.translation, "cached long-page section");
          translatedChunk = memoryHit.translation;
          usedMemory = true;
          console.log(`[LONG_TRANSLATION_MEMORY_HIT] ${i + 1}/${chunks.length}`);
        } catch (qualityError) {
          console.warn(`[LONG_TRANSLATION_MEMORY_QUALITY_REJECTED] ${sourceLang}->${targetLang}; chunk=${i + 1}/${chunks.length}`);
          // Preserve the saved section row; bypass it for this request only.
        }
      }

      if (!translatedChunk) {
        const cachedHit = await db.findWordMatch(chunk, sourceLang, targetLang, { skipVerified: true });
        if (cachedHit?.translation) {
          try {
            requireUsableTranslation(chunk, cachedHit.translation, "cached dictionary long-page section");
            translatedChunk = cachedHit.translation;
            usedAI = true;
            console.log(`[LONG_TRANSLATION_CACHED_SECTION_HIT] ${i + 1}/${chunks.length}`);
          } catch (qualityError) {
            console.warn(`[LONG_TRANSLATION_CACHED_SECTION_REJECTED] ${sourceLang}->${targetLang}; chunk=${i + 1}/${chunks.length}`);
          }
        }
      }

      if (!translatedChunk) {
        translatedChunk = await aiTranslate(chunk, sourceLang, targetLang);
        usedAI = true;
        if (!translatedChunk) throw new Error("Empty translation returned for page section " + (i + 1));
        db.recordTranslationMemory({
          sourceText: chunk,
          targetText: translatedChunk,
          sourceLang,
          targetLang,
          source: "ai_long_section",
          userId: null,
        }).catch((e) => console.error("[long-translation-memory-save]", e));
      }
    }

    if (!translatedChunk) throw new Error("Empty translation returned for page section " + (i + 1));
    translated.push(translatedChunk);
    console.log(`[LONG_TRANSLATION_PROGRESS] ${i + 1}/${chunks.length}`);
  }

  return {
    translation: translated.join("\n\n"),
    source: usedAI ? "ai" : usedDictionary && !usedMemory ? "dictionary" : "memory",
  };
}

app.post("/translate", optionalAuth, rateLimit("translate", 60, 60_000), asyncRoute(async (req, res) => {
  const { text, direction } = req.body || {};
  let { sourceLang, targetLang } = req.body || {};
  if (!text || !text.trim()) return res.status(400).json({ error: "text is required." });

  if (!sourceLang || !targetLang) { // legacy 'direction' param
    if (direction === "en-bm") { sourceLang = "eng"; targetLang = "bem"; }
    else { sourceLang = "bem"; targetLang = "eng"; }
  }
  if (!isValidLang(sourceLang) || !isValidLang(targetLang)) {
    return res.status(400).json({ error: `Unsupported language. Supported codes: ${LANG_CODES.join(", ")}` });
  }
  if (sourceLang === targetLang) return res.status(400).json({ error: "Source and target language must be different." });

  // Exact verified dictionary entries always outrank cached AI output.
  // A dictionary-sourced memory upsert below also replaces any stale cached target.
  const verifiedHit = await db.findVerifiedWordMatch(text, sourceLang, targetLang);
  if (verifiedHit?.translation) {
    try {
      requireUsableTranslation(text, verifiedHit.translation, "verified dictionary result");
      console.log(`[VERIFIED_DICTIONARY_HIT] ${sourceLang}->${targetLang} direct`);
      db.recordTranslationUsage({
        en: text.trim(), bm: verifiedHit.translation.trim(), sourceLang, targetLang,
        source: "dictionary", userId: req.user ? req.user.id : null,
      }).catch((e) => console.error("[dictionary-save]", e));
      db.recordTranslationMemory({
        sourceText: text.trim(), targetText: verifiedHit.translation.trim(),
        sourceLang, targetLang, source: "dictionary",
        userId: req.user ? req.user.id : null,
      }).catch((e) => console.error("[translation-memory-save]", e));
      return res.json(verifiedHit);
    } catch (qualityError) {
      console.warn(`[VERIFIED_DICTIONARY_QUALITY_REJECTED] ${sourceLang}->${targetLang}; continuing with validated cache/AI`);
    }
  }

  if (text.length > LONG_TRANSLATION_CHARS) {
    try {
      const pageResult = await translateLongText(text, sourceLang, targetLang);
      if (pageResult?.translation) {
        const pageTranslation = pageResult.translation;
        // Validate the complete assembled page as a final safety net. If any
        // cache/provider chunk slipped through, return a clean error instead
        // of presenting clearly corrupted text as a successful translation.
        requireUsableTranslation(text, pageTranslation, "assembled long-page translation");
        // Long-page results belong in translation memory, never as dictionary headwords.
        // Recording once here also counts an accepted page-cache hit exactly once.
        db.recordTranslationMemory({
          sourceText: text.trim(), targetText: pageTranslation,
          sourceLang, targetLang, source: pageResult.source === "dictionary" ? "dictionary" : "ai_long_page",
          userId: req.user ? req.user.id : null,
        }).catch((e) => console.error("[long-page-memory-save]", e));
        const source = pageResult.source || "ai";
        return res.json({
          translation: pageTranslation,
          source,
          label: source === "memory"
            ? "Saved translation — BembaHub translation memory."
            : source === "dictionary"
              ? "Verified dictionary translation — BembaHub."
              : "AI Translation — page translated in context-aware sections and saved to translation memory."
        });
      }
    } catch (e) {
      if (e instanceof QuotaExceededError) return sendQuotaResponse(res, e);
      console.error("[LONG_TRANSLATION_FAILED]", e);
      return res.status(503).json({ error: "Long-page translation is temporarily unavailable. Please try again shortly." });
    }
  }

  // Short-text translation memory is checked after the long-text path, because
  // long text must first check whether newly verified dictionary words exist.
  const memoryHit = await db.findTranslationMemory(text, sourceLang, targetLang);
  if (memoryHit) {
    try {
      requireUsableTranslation(text, memoryHit.translation, "saved translation memory");
      console.log(`[TRANSLATION_MEMORY_HIT] ${sourceLang}->${targetLang}`);
      return res.json(memoryHit);
    } catch (qualityError) {
      console.warn(`[TRANSLATION_MEMORY_QUALITY_REJECTED] ${sourceLang}->${targetLang}; suspicious saved output ignored`);
      // Preserve the saved translation-memory row; bypass it for this request only.
    }
  }

  // Dictionary-first, always — this is what keeps BembaHub working at all
  // once Gemini's quota is exhausted, and it's why most requests never touch
  // Gemini to begin with.
  const hit = await db.findWordMatch(text, sourceLang, targetLang, { skipVerified: true });
  if (hit) {
    try {
      requireUsableTranslation(text, hit.translation, "saved dictionary result");
    } catch (qualityError) {
      console.warn(`[DICTIONARY_QUALITY_REJECTED] ${sourceLang}->${targetLang}; saved result ignored`);
      // Do not return or cache a suspicious dictionary value; continue to AI.
      hit.translation = null;
    }
  }
  if (hit?.translation) {
    console.log(`[DICTIONARY_HIT] ${sourceLang}->${targetLang} direct`);
    db.recordTranslationUsage({ en: text.trim(), bm: hit.translation.trim(), sourceLang, targetLang, source: hit.source, userId: req.user ? req.user.id : null })
      .catch((e) => console.error("[dictionary-save]", e));
    db.recordTranslationMemory({
      sourceText: text.trim(),
      targetText: hit.translation.trim(),
      sourceLang,
      targetLang,
      source: hit.source || "dictionary",
      userId: req.user ? req.user.id : null,
    }).catch((e) => console.error("[translation-memory-save]", e));
    return res.json(hit);
  }

  // Neither side is English: pivot through English rather than risk an
  // unreliable single-hop cross-language prompt (spec #2). Before spending a
  // Gemini call on either hop, check whether the dictionary already has it —
  // a bridge that's half-known costs one AI call instead of two, and one
  // that's fully known (both hops previously cached) costs zero.
  const viaEnglish = sourceLang !== "eng" && targetLang !== "eng";
  try {
    let translation;
    if (!viaEnglish) {
      translation = await aiTranslate(text, sourceLang, targetLang);
    } else {
      const hop1 = await db.findWordMatch(text, sourceLang, "eng");
      const toEnglish = hop1 ? hop1.translation : await aiTranslate(text, sourceLang, "eng");
      if (hop1) console.log(`[DICTIONARY_HIT] bridge hop1 ${sourceLang}->eng`);

      if (!toEnglish) {
        translation = "";
      } else {
        const hop2 = await db.findWordMatch(toEnglish, "eng", targetLang);
        translation = hop2 ? hop2.translation : await aiTranslate(toEnglish, "eng", targetLang);
        if (hop2) console.log(`[DICTIONARY_HIT] bridge hop2 eng->${targetLang}`);
      }
    }
    if (!translation) return res.status(404).json({ error: "Word not found." });
    // Validate the final result against the original input as well as each AI
    // hop. This catches cross-language bridge results that are unchanged.
    translation = requireUsableTranslation(text, translation, "final translation");
    db.recordTranslationUsage({ en: text.trim(), bm: translation, sourceLang, targetLang, source: "ai", userId: req.user ? req.user.id : null })
      .catch((e) => console.error("[dictionary-save]", e));
    db.recordTranslationMemory({
      sourceText: text.trim(),
      targetText: translation,
      sourceLang,
      targetLang,
      source: "ai",
      userId: req.user ? req.user.id : null,
    }).catch((e) => console.error("[translation-memory-save]", e));
    res.json({
      translation, source: "ai",
      label: viaEnglish
        ? "AI Translation (via English) — experimental for this language pair, verify carefully."
        : "AI Translation — verify accuracy. You can suggest a correction below.",
    });
  } catch (e) {
    if (e instanceof QuotaExceededError) return sendQuotaResponse(res, e);
    console.error(e);
    // Never save anything, never claim success — spec #14.
    res.status(503).json({ error: "Translation service temporarily unavailable. Please try again shortly." });
  }
}));

/* ══════════════════════════════════════════
   OCR
══════════════════════════════════════════ */
app.post("/ocr", rateLimit("ocr", 20, 60_000), asyncRoute(async (req, res) => {
  const { imageBase64, mimeType } = req.body || {};
  if (!imageBase64) return res.status(400).json({ error: "imageBase64 is required." });
  try {
    const response = await callGemini(() => ai.models.generateContent({
      model: "gemini-flash-latest",
      contents: [{
        role: "user",
        parts: [
          { text: "You are an OCR specialist. Extract ALL visible text from this image exactly as it appears. If no text is visible, respond with: NO_TEXT_FOUND\nReturn ONLY the text — no commentary." },
          { inlineData: { mimeType: mimeType || "image/jpeg", data: imageBase64 } },
        ],
      }],
    }), "ocr");
    const text = (response.text || "").trim();
    res.json({ text: text || "NO_TEXT_FOUND" });
  } catch (e) {
    if (e instanceof QuotaExceededError) return sendQuotaResponse(res, e);
    console.error(e);
    res.status(503).json({ error: "Translation service temporarily unavailable. Please try again shortly." });
  }
}));

/* ══════════════════════════════════════════
   AI CHAT ASSISTANT (with persisted history)
══════════════════════════════════════════ */
app.get("/chat/history", requireAuth, asyncRoute(async (req, res) => {
  res.json({ messages: await db.listChatMessages(req.user.id) });
}));

app.post("/chat", requireAuth, rateLimit("chat", 30, 60_000), asyncRoute(async (req, res) => {
  const { message } = req.body || {};
  if (!message) return res.status(400).json({ error: "message is required." });

  const past = await db.listChatMessages(req.user.id);
  const contents = [
    { role: "user", parts: [{ text: "You are the BembaHub AI assistant. Help with English-Bemba translation, grammar explanations, and vocabulary questions. Be concise and friendly." }] },
    { role: "model", parts: [{ text: "Understood — I'm ready to help with Bemba translation and grammar." }] },
    ...past.slice(-20).map((h) => ({ role: h.role === "assistant" ? "model" : "user", parts: [{ text: h.text }] })),
    { role: "user", parts: [{ text: message }] },
  ];

  await db.saveChatMessage(req.user.id, "user", message);
  try {
    const response = await callGemini(() => ai.models.generateContent({ model: "gemini-flash-latest", contents }), "chat");
    const reply = response.text || "Sorry, I couldn't generate a response.";
    await db.saveChatMessage(req.user.id, "assistant", reply);
    res.json({ reply });
  } catch (e) {
    if (e instanceof QuotaExceededError) return sendQuotaResponse(res, e);
    console.error(e);
    res.status(503).json({ error: "Translation unavailable. Please try again shortly." });
  }
}));

app.delete("/chat/history", requireAuth, asyncRoute(async (req, res) => {
  await db.clearChatMessages(req.user.id);  res.json({ cleared: true });
}));

/* ══════════════════════════════════════════
   DICTIONARY  (public) — 8 languages: English + 7 Zambian languages
══════════════════════════════════════════ */
app.get("/languages", (req, res) => res.json({ languages: LANGUAGES }));

app.get("/dictionary", asyncRoute(async (req, res) => {
  const { q, cat, sourceLang, targetLang } = req.query;
  if (q && q.trim().length >= 2) db.logSearch(q.trim()).catch((e) => console.error("[search-log]", e));
  const [words, categories] = await Promise.all([db.searchWords(q, sourceLang, targetLang, cat), db.getCategories()]);
  res.json({ words, categories, languages: LANGUAGES });
}));

// Same as GET /dictionary — a dedicated path per the API spec, for
// autocomplete/search-focused callers. Shares the exact same logic.
app.get("/dictionary/search", asyncRoute(async (req, res) => {
  const { q, sourceLang, targetLang } = req.query;
  if (q && q.trim().length >= 2) db.logSearch(q.trim()).catch((e) => console.error("[search-log]", e));
  const words = await db.searchWords(q, sourceLang, targetLang, null);
  res.json({ words });
}));

app.get("/dictionary/stats", requireAuth, requireRole("admin", "moderator"), asyncRoute(async (req, res) => {
  res.json(await db.dictionaryStats());
}));

app.get("/dictionary/word-of-day", asyncRoute(async (req, res) => {
  const word = await db.wordOfDay(req.query.targetLang);
  if (!word) return res.status(404).json({ error: "Word not found." });
  res.json({ word });
}));

// Explicit manual-record endpoint per API spec. In normal operation
// /translate already records automatically (spec #21) — this exists for
// completeness and for any future caller that translates outside that route
// (still requires auth so it can't be used to spam the dictionary anonymously).
app.post("/dictionary/record-translation", requireAuth, rateLimit("record", 60, 60_000), asyncRoute(async (req, res) => {
  const { sourceText, translatedText, sourceLang, targetLang, source } = req.body || {};
  if (!isValidLang(sourceLang) || !isValidLang(targetLang)) return res.status(400).json({ error: "Invalid source/target language." });
  const word = await db.recordTranslationUsage({ en: sourceText, bm: translatedText, sourceLang, targetLang, source: source || "user_contribution", userId: req.user.id });
  if (!word) return res.status(400).json({ error: "Nothing valid to record." });
  res.status(201).json({ word });
}));

app.post("/dictionary/report", requireAuth, rateLimit("report", 20, 60 * 60_000), asyncRoute(async (req, res) => {
  const { wordId, reason } = req.body || {};
  const allowed = ["incorrect", "wrong_language", "spelling", "offensive", "duplicate", "other"];
  if (!wordId || !allowed.includes(reason)) return res.status(400).json({ error: "wordId and a valid reason are required." });
  const word = await db.getWordById(Number(wordId));
  if (!word) return res.status(404).json({ error: "Word not found." });
  const report = await db.createReport(word.id, req.user.id, reason);
  await db.logActivity(`"${word.en}" reported (${reason}) by ${req.user.name}`, "red");
  res.status(201).json({ report });
}));

app.post("/dictionary/suggest", requireAuth, rateLimit("suggest", 30, 60 * 60_000), asyncRoute(async (req, res) => {
  const { en, bm, cat, pos, pron, ex, definition, synonyms, antonyms, sourceLang, targetLang } = req.body || {};
  if (!en || !bm) return res.status(400).json({ error: "en and bm are required." });
  const srcLang = isValidLang(sourceLang) ? sourceLang : "eng";
  const tgtLang = isValidLang(targetLang) ? targetLang : "bem";
  const entry = await db.createPending({
    type: "word", en, bm, cat, pos, pron, ex, definition, sourceLang: srcLang, targetLang: tgtLang,
    synonyms: Array.isArray(synonyms) ? synonyms : [], antonyms: Array.isArray(antonyms) ? antonyms : [],
    by_name: req.user.name, by_id: req.user.id,
  });
  const user = await db.addUserPoints(req.user.id, 2);
  await db.logActivity(`"${en}" submitted by ${req.user.name}`, "gold");
  res.status(201).json({ entry, user: publicUser(user) });
}));

app.post("/dictionary/correct", requireAuth, rateLimit("correct", 30, 60 * 60_000), asyncRoute(async (req, res) => {
  const { wordId, suggested, reason } = req.body || {};
  const cleanSuggested = typeof suggested === "string" ? suggested.trim() : "";
  if (!wordId || !cleanSuggested) return res.status(400).json({ error: "wordId and a suggested translation are required." });
  if (cleanSuggested.length > 500) return res.status(400).json({ error: "Suggested translation is too long." });
  const original = await db.getWordById(Number(wordId));
  if (!original) return res.status(404).json({ error: "Word not found." });
  const entry = await db.createPending({
    type: "correction", en: original.en, original: original.bm, suggested: cleanSuggested, reason: typeof reason === "string" ? reason.trim().slice(0, 500) : "", cat: original.cat,
    sourceLang: original.source_lang, targetLang: original.target_lang,
    by_name: req.user.name, by_id: req.user.id,
  });
  await db.logActivity(`Correction for "${original.en}" submitted by ${req.user.name}`, "gold");
  res.status(201).json({ entry });
}));

app.get("/dictionary/mine", requireAuth, asyncRoute(async (req, res) => {
  res.json({ entries: await db.listPendingByUser(req.user.id) });
}));

app.get("/dictionary/pending", requireAuth, requireRole("admin", "moderator"), asyncRoute(async (req, res) => {
  res.json({ entries: await db.listPending() });
}));

app.post("/dictionary/pending/:id/review", requireAuth, requireRole("admin", "moderator"), asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body || {};
  if (!["approved", "rejected"].includes(status)) return res.status(400).json({ error: "status must be approved or rejected." });
  const entry = await db.getPendingById(id);
  if (!entry) return res.status(404).json({ error: "Pending entry not found." });
  await db.setPendingStatus(id, status);

  if (status === "approved") {
    if (entry.type === "word") {
      await db.insertApprovedWord({
        en: entry.en, bm: entry.bm, cat: entry.cat, pos: entry.pos, pron: entry.pron, ex: entry.ex,
        definition: entry.definition, synonyms: entry.synonyms, antonyms: entry.antonyms, contrib: entry.by_name,
        sourceLang: entry.source_lang, targetLang: entry.target_lang,
      });
    } else if (entry.type === "correction") {
      const updated = await db.updateWordTranslation(entry.en, entry.suggested, entry.source_lang, entry.target_lang);
      if (!updated) console.error(`[correction-no-match] pending #${id}: no word matched en="${entry.en}" ${entry.source_lang}->${entry.target_lang} — correction approved but nothing was actually updated`);
    }
    await db.addUserPoints(entry.by_id, entry.type === "correction" ? 5 : 10);
    await db.logActivity(`"${entry.en}" approved by ${req.user.name}`, "green");
    await db.createNotification(entry.by_id, `Your submission "${entry.en}" was approved! +${entry.type === "correction" ? 5 : 10} pts`, "success");
  } else {
    await db.logActivity(`"${entry.en}" rejected by ${req.user.name}`, "red");
    await db.createNotification(entry.by_id, `Your submission "${entry.en}" was not approved.`, "warning");
  }
  res.json({ entry: await db.getPendingById(id) });
}));

/* ── /dictionary/candidates — kept for backward compatibility with the
   previous (single-language) admin panel. Equivalent to /admin/dictionary/*
   below; both share the same db functions. New frontend code uses the
   /admin/dictionary/* namespace per the current API spec. ── */
app.get("/dictionary/candidates", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const { status, q, sourceLang, targetLang, sort } = req.query;
  res.json({ entries: await db.listDictionaryCandidates({ status, q, sourceLang, targetLang, sort }) });
}));
app.post("/dictionary/candidates/:id/verify", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const word = await db.setWordStatus(Number(req.params.id), "verified");
  if (!word) return res.status(404).json({ error: "Word not found." });
  await db.logActivity(`"${word.en}" verified by ${req.user.name}`, "green");
  res.json({ word });
}));
app.post("/dictionary/candidates/:id/reject", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const word = await db.setWordStatus(Number(req.params.id), "rejected");
  if (!word) return res.status(404).json({ error: "Word not found." });
  await db.logActivity(`"${word.en}" rejected by ${req.user.name}`, "red");
  res.json({ word });
}));
app.put("/dictionary/candidates/:id", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const { en, bm, cat, pos, pron, ex, definition, synonyms, antonyms, sourceLang, targetLang } = req.body || {};
  if (!en || !bm) return res.status(400).json({ error: "en and bm are required." });
  const word = await db.updateWordFull(Number(req.params.id), {
    en, bm, cat, pos, pron, ex, definition, sourceLang, targetLang,
    synonyms: Array.isArray(synonyms) ? synonyms : [], antonyms: Array.isArray(antonyms) ? antonyms : [],
  });
  if (!word) return res.status(404).json({ error: "Word not found." });
  res.json({ word });
}));
app.delete("/dictionary/candidates/:id", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const ok = await db.deleteWord(Number(req.params.id));
  if (!ok) return res.status(404).json({ error: "Word not found." });
  res.json({ deleted: true });
}));

/* ══════════════════════════════════════════
   ADMIN DICTIONARY NAMESPACE — the primary admin dictionary-management API.
   Same underlying logic as /dictionary/candidates above.
══════════════════════════════════════════ */
app.get("/admin/ai-provider", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const selected = await readPreferredAIProvider();
  res.json({
    provider: selected,
    providers: [
      { id: "gemini", label: "Google Gemini", configured: isAIProviderConfigured("gemini") },
      { id: "groq", label: "Groq", configured: isAIProviderConfigured("groq") },
      { id: "openrouter", label: "OpenRouter", configured: isAIProviderConfigured("openrouter") },
      { id: "mistral", label: "Mistral", configured: isAIProviderConfigured("mistral") },
      { id: "huggingface", label: "Hugging Face", configured: isAIProviderConfigured("huggingface") },
      { id: "cloudflare", label: "Cloudflare Workers AI", configured: isAIProviderConfigured("cloudflare") }
    ]
  });
}));

app.put("/admin/ai-provider", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const provider = typeof req.body?.provider === "string" ? req.body.provider : "";
  if (!["auto", ...AI_PROVIDER_ORDER].includes(provider)) {
    return res.status(400).json({ error: "Choose a supported AI provider." });
  }
  if (provider !== "auto" && !isAIProviderConfigured(provider)) {
    return res.status(400).json({ error: "That provider is not configured. Add its API key in Render environment settings first." });
  }
  await db.pool.query(
    "INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
    ["ai_primary_provider", provider]
  );
  preferredAIProvider = provider;
  res.json({ success: true, provider });
}));

app.post("/admin/dictionary/import", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const { entries, sourceName, sourceUrl, sourceLicense, defaultStatus } = req.body || {};
  if (!Array.isArray(entries) || !entries.length) return res.status(400).json({ error: "entries must be a non-empty array." });
  if (entries.length > 5000) return res.status(400).json({ error: "A single import is limited to 5000 entries. Use multiple batches." });
  if (!sourceName || !sourceLicense) return res.status(400).json({ error: "sourceName and sourceLicense are required." });

  const result = await db.bulkImportDictionary({
    entries, sourceName, sourceUrl, sourceLicense,
    importedBy: req.user.id,
    defaultStatus: defaultStatus === "verified" ? "verified" : "unverified",
  });
  await db.logActivity(`Dictionary import: ${result.importedCount} entries from "${sourceName}" by ${req.user.name}`, "sky");
  res.status(201).json({ success: true, ...result });
}));

app.post("/admin/dictionary/import-starter", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const result = await db.importStarterDictionary(req.user.id);
  await db.logActivity("BembaHub starter dictionary pack imported by " + req.user.name, "sky");
  res.status(201).json({ success:true, ...result });
}));

app.get("/admin/dictionary", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const { status, q, sourceLang, targetLang, sort } = req.query;
  res.json({ entries: await db.listDictionaryCandidates({ status, q, sourceLang, targetLang, sort }) });
}));
app.get("/admin/dictionary/all", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const { page, limit, status, q, sourceLang, targetLang, sort } = req.query;
  const result = await db.listAllDictionaryEntries({ page, limit, status, q, sourceLang, targetLang, sort });
  res.json(result);
}));
app.get("/admin/dictionary/candidates", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const { status, q, sourceLang, targetLang, sort } = req.query;
  res.json({ entries: await db.listDictionaryCandidates({ status: status || "unverified", q, sourceLang, targetLang, sort }) });
}));
app.post("/admin/dictionary/:id/verify", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const word = await db.setWordStatus(Number(req.params.id), "verified");
  if (!word) return res.status(404).json({ error: "Word not found." });
  await db.logActivity(`"${word.en}" verified by ${req.user.name}`, "green");
  res.json({ word });
}));
app.post("/admin/dictionary/:id/reject", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const word = await db.setWordStatus(Number(req.params.id), "rejected");
  if (!word) return res.status(404).json({ error: "Word not found." });
  await db.logActivity(`"${word.en}" rejected by ${req.user.name}`, "red");
  res.json({ word });
}));
app.post("/admin/dictionary/:id/high-confidence", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const { rows } = await db.pool.query("UPDATE words SET high_confidence=true, updated_at=now() WHERE id=$1 RETURNING *", [Number(req.params.id)]);
  if (!rows[0]) return res.status(404).json({ error: "Word not found." });  res.json({ word: rows[0] });
}));
app.post("/admin/dictionary/:id/reset-confidence", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const word = await db.resetConfidence(Number(req.params.id));
  if (!word) return res.status(404).json({ error: "Word not found." });
  res.json({ word });
}));
app.get("/admin/dictionary/:id/reports", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  res.json({ reports: await db.listReportsForWord(Number(req.params.id)) });
}));
app.post("/admin/dictionary/reports/:id/reviewed", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const report = await db.markReportReviewed(Number(req.params.id));
  if (!report) return res.status(404).json({ error: "Report not found." });
  await db.recalcConfidence(report.word_id);
  res.json({ report });
}));
app.put("/admin/dictionary/:id", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const { en, bm, cat, pos, pron, ex, definition, synonyms, antonyms, sourceLang, targetLang } = req.body || {};
  if (!en || !bm) return res.status(400).json({ error: "en and bm are required." });
  const word = await db.updateWordFull(Number(req.params.id), {
    en, bm, cat, pos, pron, ex, definition, sourceLang, targetLang,
    synonyms: Array.isArray(synonyms) ? synonyms : [], antonyms: Array.isArray(antonyms) ? antonyms : [],
  });
  if (!word) return res.status(404).json({ error: "Word not found." });
  res.json({ word });
}));
app.delete("/admin/dictionary/:id", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const ok = await db.deleteWord(Number(req.params.id));
  if (!ok) return res.status(404).json({ error: "Word not found." });
  res.json({ deleted: true });
}));

// MUST be the last /dictionary/* route registered — otherwise it would
// shadow every literal path above (e.g. /dictionary/search, /dictionary/mine).
app.get("/dictionary/:id", asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(404).json({ error: "Word not found." });
  const word = await db.getWordById(id);
  if (!word || word.status !== "verified") return res.status(404).json({ error: "Word not found." });
  res.json({ word });
}));

/* ══════════════════════════════════════════
   FAVORITES
══════════════════════════════════════════ */
app.get("/favorites", requireAuth, asyncRoute(async (req, res) => {
  res.json({ favorites: await db.listFavorites(req.user.id) });
}));
app.post("/favorites", requireAuth, asyncRoute(async (req, res) => {
  const { wordId } = req.body || {};
  const word = await db.getWordById(Number(wordId));
  if (!word) return res.status(404).json({ error: "Word not found." });
  await db.addFavorite(req.user.id, word.id);
  res.status(201).json({ favorited: true });
}));
app.delete("/favorites/:wordId", requireAuth, asyncRoute(async (req, res) => {
  await db.removeFavorite(req.user.id, Number(req.params.wordId));
  res.json({ favorited: false });
}));

/* ══════════════════════════════════════════
   HISTORY
══════════════════════════════════════════ */
app.get("/history", requireAuth, asyncRoute(async (req, res) => {
  res.json({ entries: await db.listHistory(req.user.id, req.query.kind) });
}));
app.post("/history", requireAuth, asyncRoute(async (req, res) => {
  const { kind, input, output, source, translationMethod, sourceLang, targetLang } = req.body || {};
  if (!kind || !input || !output) return res.status(400).json({ error: "kind, input and output are required." });
  res.status(201).json({ entry: await db.addHistory(req.user.id, kind, input, output, source, translationMethod, sourceLang, targetLang) });
}));
app.delete("/history", requireAuth, asyncRoute(async (req, res) => {
  await db.clearHistory(req.user.id, req.query.kind);
  res.json({ cleared: true });
}));

/* ══════════════════════════════════════════
   NOTIFICATIONS
══════════════════════════════════════════ */
app.get("/notifications", requireAuth, asyncRoute(async (req, res) => {
  res.json({ notifications: await db.listNotifications(req.user.id) });
}));
app.post("/notifications/:id/read", requireAuth, asyncRoute(async (req, res) => {
  await db.markNotificationRead(Number(req.params.id), req.user.id);
  res.json({ success: true });
}));
app.post("/notifications/read-all", requireAuth, asyncRoute(async (req, res) => {
  await db.markAllNotificationsRead(req.user.id);
  res.json({ success: true });
}));

/* ══════════════════════════════════════════
   COMMUNITY (Q&A)
══════════════════════════════════════════ */
app.get("/community/posts", asyncRoute(async (req, res) => {
  res.json({ posts: await db.listPosts() });
}));
app.post("/community/posts", requireAuth, rateLimit("community-post", 15, 60 * 60_000), asyncRoute(async (req, res) => {
  const { title, body } = req.body || {};
  if (!title || !body) return res.status(400).json({ error: "title and body are required." });
  const post = await db.createPost(req.user.id, title, body);
  await db.logActivity(`${req.user.name} asked: "${title}"`, "sky");
  res.status(201).json({ post });
}));
app.get("/community/posts/:id", asyncRoute(async (req, res) => {
  const post = await db.getPost(Number(req.params.id));
  if (!post) return res.status(404).json({ error: "Post not found." });
  const comments = await db.listComments(post.id);
  res.json({ post, comments });
}));
app.post("/community/posts/:id/comments", requireAuth, rateLimit("community-comment", 40, 60 * 60_000), asyncRoute(async (req, res) => {
  const { body } = req.body || {};
  if (!body) return res.status(400).json({ error: "body is required." });
  const post = await db.getPost(Number(req.params.id));
  if (!post) return res.status(404).json({ error: "Post not found." });
  const comment = await db.addComment(post.id, req.user.id, body);
  if (post.user_id !== req.user.id) await db.createNotification(post.user_id, `${req.user.name} answered your question: "${post.title}"`, "info");
  res.status(201).json({ comment });
}));
app.post("/community/posts/:id/like", requireAuth, asyncRoute(async (req, res) => {
  const liked = await db.toggleLike(Number(req.params.id), req.user.id);
  res.json({ liked });
}));
app.post("/community/posts/:id/report", requireAuth, rateLimit("community-report", 20, 60 * 60_000), asyncRoute(async (req, res) => {
  const { reason } = req.body || {};
  if (!reason) return res.status(400).json({ error: "reason is required." });
  const report = await db.reportPost(Number(req.params.id), req.user.id, reason);
  res.status(201).json({ report });
}));
app.get("/community/reports", requireAuth, requireRole("admin", "moderator"), asyncRoute(async (req, res) => {
  res.json({ reports: await db.listReports() });
}));
app.patch("/community/reports/:id", requireAuth, requireRole("admin", "moderator"), asyncRoute(async (req, res) => {
  const { removePost } = req.body || {};
  const report = await db.resolveReport(Number(req.params.id), !!removePost);
  if (!report) return res.status(404).json({ error: "Report not found." });
  await db.logActivity(`Report #${report.id} resolved by ${req.user.name}${removePost ? " (post removed)" : ""}`, "red");
  res.json({ report });
}));

/* ══════════════════════════════════════════
   QUIZ
══════════════════════════════════════════ */
app.get("/quiz", asyncRoute(async (req, res) => {
  const count = Math.min(Number(req.query.count) || 10, 20);
  let { sourceLang, targetLang, direction } = req.query;
  if (!sourceLang || !targetLang) {
    if (direction === "bm-en") { sourceLang = "bem"; targetLang = "eng"; }
    else { sourceLang = "eng"; targetLang = "bem"; }
  }
  if (!isValidLang(sourceLang) || !isValidLang(targetLang)) {
    return res.status(400).json({ error: `Unsupported language. Supported codes: ${LANG_CODES.join(", ")}` });
  }
  const words = await db.randomWords(Math.max(count, 4), sourceLang, targetLang);
  if (words.length < 4) return res.status(404).json({ error: "Not enough verified words for this language pair yet." });
  const questions = words.slice(0, count).map((w) => {
    const distractors = words.filter((x) => x.id !== w.id).sort(() => Math.random() - 0.5).slice(0, 3).map((x) => x.bm);
    const choices = [...distractors, w.bm].sort(() => Math.random() - 0.5);
    return { wordId: w.id, prompt: w.en, choices };
  });
  res.json({ sourceLang, targetLang, questions });
}));

app.post("/quiz/submit", requireAuth, asyncRoute(async (req, res) => {
  const { answers } = req.body || {}; // answers: [{wordId, chosen}]
  if (!Array.isArray(answers) || !answers.length) return res.status(400).json({ error: "answers array is required." });
  let score = 0;
  const results = [];
  for (const a of answers) {
    const word = await db.getWordById(Number(a.wordId));
    if (!word) continue;
    const isCorrect = (a.chosen || "").trim().toLowerCase() === word.bm.trim().toLowerCase();
    if (isCorrect) score++;
    results.push({ wordId: word.id, correct: isCorrect, correctAnswer: word.bm });
  }
  await db.saveQuizAttempt(req.user.id, score, answers.length);
  await db.addUserPoints(req.user.id, score);
  res.json({ score, total: answers.length, results });
}));

app.get("/quiz/history", requireAuth, asyncRoute(async (req, res) => {
  res.json({ attempts: await db.listQuizAttempts(req.user.id) });
}));

/* ══════════════════════════════════════════
   USERS (admin) + LEADERBOARD + ANALYTICS
══════════════════════════════════════════ */
app.get("/users", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  res.json({ users: (await db.listUsers()).map(publicUser) });
}));
app.patch("/users/:id/status", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const target = await db.getUserById(Number(req.params.id));
  if (!target) return res.status(404).json({ error: "User not found." });
  const next = target.status === "active" ? "suspended" : "active";
  const user = await db.setUserStatus(target.id, next);
  await db.logActivity(`User "${user.name}" ${user.status} by admin`, "red");
  res.json({ user: publicUser(user) });
}));
app.get("/leaderboard", asyncRoute(async (req, res) => {
  res.json({ leaderboard: (await db.leaderboard()).map(publicUser) });}));
app.get("/stats/overview", requireAuth, asyncRoute(async (req, res) => {
  res.json(await db.statsOverview());
}));
app.get("/activity", requireAuth, requireRole("admin", "moderator"), asyncRoute(async (req, res) => {
  res.json({ activity: await db.listActivity() });
}));
app.get("/analytics", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  res.json(await db.analyticsSummary());
}));

app.get("/admin/translation-memory/stats", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  res.json(await db.translationMemoryStats());
}));

/* ══════════════════════════════════════════
   RESUMABLE LISELI 7-LANGUAGE ROW IMPORT
   Uses Hugging Face Dataset Viewer /rows in 100-row pages.
   Progress is persisted after every page so Render restarts resume.
══════════════════════════════════════════ */
const LISELI_DATASET = "GiJoeHansFranz/Liseli";
const LISELI_PARQUET_DISCOVERY_URL = "https://datasets-server.huggingface.co/parquet?dataset=GiJoeHansFranz%2FLiseli";
const LISELI_TOTAL_ROWS = 43010;
const LISELI_BATCH_SIZE = 250;
const LISELI_SOURCE_NAME = "Liseli — Zambian Language Dataset";
const LISELI_SOURCE_URL = "https://huggingface.co/datasets/GiJoeHansFranz/Liseli";
const LISELI_SOURCE_LICENSE = "CC-BY-SA-4.0 — retain attribution and comply with upstream licenses.";
const LISELI_LANG_MAP = { bemba:"bem", nyanja:"nya", tonga:"toi", lozi:"loz", luvale:"lue", lunda:"lun", kaonde:"kqn" };
let liseliWorkerRunning = false;

async function getLiseliJob(id) {
  const { rows } = await db.pool.query("SELECT * FROM dictionary_import_jobs WHERE id=$1", [id]);
  return rows[0] || null;
}

async function updateLiseliJob(id, patch) {
  const allowed = ["status","next_offset","processed_rows","imported_count","skipped_count","error_message","started_at","completed_at"];
  const keys = Object.keys(patch).filter(k => allowed.includes(k));
  if (!keys.length) return getLiseliJob(id);
  const values = keys.map(k => patch[k]);
  const set = keys.map((k,i) => k + "=$" + (i+1)).join(", ");
  values.push(id);
  const { rows } = await db.pool.query("UPDATE dictionary_import_jobs SET " + set + ", updated_at=now() WHERE id=$" + values.length + " RETURNING *", values);
  return rows[0] || null;
}

/*
 * Liseli importer
 *
 * The Dataset Viewer /rows endpoint is generated on demand and was returning
 * HTTP 500 for this dataset. The dataset card declares the dictionary as the
 * real file dictionary/entries.parquet, so BembaHub now reads that source
 * file directly from the Hugging Face Hub instead of going through
 * datasets-server. This keeps the import resumable and removes the failing
 * /rows dependency.
 */
async function downloadLiseliDictionary() {
  // Liseli's own README declares the dictionary source file as:
  // dictionary/entries.parquet. Read that real file directly from the dataset
  // instead of using Dataset Viewer conversion URLs, which are currently
  // returning 404s for this dataset.
  const fileUrl = "https://huggingface.co/datasets/GiJoeHansFranz/Liseli/resolve/main/dictionary/entries.parquet?download=true";
  let lastError = null;

  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      console.log("[LISELI_FILE_FETCH_ATTEMPT]", attempt, fileUrl);

      const response = await fetch(fileUrl, {
        headers: {
          "User-Agent": "BembaHub-Liseli-Importer/4.0",
          "Accept": "application/octet-stream"
        },
        redirect: "follow",
        signal: AbortSignal.timeout(120000),
      });

      if (!response.ok) {
        throw new Error("Parquet source HTTP " + response.status);
      }

      const contentType = String(response.headers.get("content-type") || "").toLowerCase();
      const buffer = Buffer.from(await response.arrayBuffer());

      const header = buffer.subarray(0, 4).toString("ascii");
      const footer = buffer.subarray(Math.max(0, buffer.length - 4)).toString("ascii");

      if (header !== "PAR1" || footer !== "PAR1") {
        throw new Error(
          "Liseli source returned non-Parquet data (content-type " +
          (contentType || "unknown") + ", size " + buffer.length + " bytes)."
        );
      }

      console.log("[LISELI_FILE_READY]", JSON.stringify({
        bytes: buffer.length,
        contentType,
        source: fileUrl
      }));

      return buffer;
    } catch (err) {
      lastError = err;
      console.error("[LISELI_FILE_FETCH]", attempt, err?.message || err);
      if (attempt < 5) {
        await new Promise(resolve => setTimeout(resolve, attempt * 5000));
      }
    }
  }

  throw new Error(
    "[liseli_file_fetch] " +
    (lastError?.message || "Liseli dictionary file request failed") +
    " after 5 attempts"
  );
}
async function runLiseliJob(jobId) {
  if (liseliWorkerRunning) return;
  liseliWorkerRunning = true;

  const FILE = "data/dictionary/liseli-7-language.jsonl";
  const BATCH_SIZE = LISELI_BATCH_SIZE;

  try {
    let job = await getLiseliJob(jobId);
    if (!job || ["completed","failed"].includes(job.status)) return;

    if (!fs.existsSync(FILE)) {
      throw new Error("[liseli_local_file] Generated Liseli JSONL pack not found: " + FILE);
    }

    await updateLiseliJob(jobId, {
      status: "running",
      started_at: job.started_at || new Date().toISOString(),
      error_message: null
    });

    const input = fs.createReadStream(FILE, { encoding: "utf8" });
    const rl = readline.createInterface({ input, crlfDelay: Infinity });

    let rowIndex = 0;
    let pending = [];
    let importedTotal = Number(job.imported_count || 0);
    let skippedTotal = Number(job.skipped_count || 0);
    const resumeOffset = Number(job.next_offset || 0);

    const flush = async () => {
      if (!pending.length) return;

      let result;
      try {
        result = await db.bulkImportDictionary({
          entries: pending,
          sourceName: LISELI_SOURCE_NAME,
          sourceUrl: LISELI_SOURCE_URL,
          sourceLicense: LISELI_SOURCE_LICENSE,
          importedBy: job.created_by,
          defaultStatus: "unverified"
        });
      } catch (err) {
        throw new Error("[database_import] " + (err?.message || err));
      }

      importedTotal += Number(result.importedCount || 0);
      skippedTotal += Number(result.skippedCount || 0);
      pending = [];

      job = await updateLiseliJob(jobId, {
        next_offset: rowIndex,
        processed_rows: rowIndex,
        imported_count: importedTotal,
        skipped_count: skippedTotal
      });

      console.log("[LISELI_LOCAL_PROGRESS]", JSON.stringify({
        jobId,
        processed: rowIndex,
        total: LISELI_TOTAL_ROWS,
        imported: importedTotal,
        skipped: skippedTotal
      }));
    };

    try {
      for await (const line of rl) {
        rowIndex++;
        if (rowIndex <= resumeOffset) continue;
        if (!line.trim()) {
          skippedTotal++;
          continue;
        }

        job = await getLiseliJob(jobId);
        if (!job || ["completed", "failed", "paused"].includes(job.status)) break;

        let row;
        try {
          row = JSON.parse(line);
        } catch (err) {
          throw new Error("[liseli_jsonl] Invalid JSONL at line " + rowIndex + ": " + err.message);        }

        const target = LISELI_LANG_MAP[String(row.language || "").trim().toLowerCase()];
        const english = String(row.english || "").trim();
        const translation = String(row.translation || "").trim();

        if (!target || !english || !translation) {
          skippedTotal++;
          continue;
        }

        pending.push({
          en: english,
          bm: translation,
          sourceLang: "eng",
          targetLang: target,
          cat: "General",
          contrib: "Liseli dataset",
          status: String(row.status || "").trim().toLowerCase() === "verified"
            ? "verified"
            : "unverified"
        });

        if (pending.length >= BATCH_SIZE) {
          await flush();
        }
      }

      if (job && job.status !== "paused") {
        await flush();

        await updateLiseliJob(jobId, {
          status: "completed",
          next_offset: Math.min(rowIndex, LISELI_TOTAL_ROWS),
          processed_rows: Math.min(rowIndex, LISELI_TOTAL_ROWS),
          imported_count: importedTotal,
          skipped_count: skippedTotal,
          completed_at: new Date().toISOString()
        });

        await db.logActivity(
          "Liseli 7-language local pack import #" + jobId + " completed: " +
          Number(importedTotal).toLocaleString() + " imported",
          "green"
        );

        console.log("[LISELI_LOCAL_COMPLETE]", JSON.stringify({
          jobId,
          processed: rowIndex,
          total: LISELI_TOTAL_ROWS,
          imported: importedTotal,
          skipped: skippedTotal
        }));
      }
    } finally {
      rl.close();
    }
  } catch (err) {
    console.error("[LISELI_IMPORT_FAILED]", err);
    await updateLiseliJob(jobId, {
      status: "failed",
      error_message: String((err && err.message) || err).slice(0, 1000)
    }).catch(() => {});
  } finally {
    liseliWorkerRunning = false;
  }
}


app.post("/admin/dictionary/import-liseli/start", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const { rows } = await db.pool.query("SELECT * FROM dictionary_import_jobs WHERE status IN ('queued','running') ORDER BY id DESC LIMIT 1");
  if (rows[0]) return res.status(409).json({ error:"A Liseli import is already running.", job:rows[0] });
  const { rows:created } = await db.pool.query(
    "INSERT INTO dictionary_import_jobs (source_name,source_url,source_license,total_rows,created_by,status) VALUES ($1,$2,$3,$4,$5,'queued') RETURNING *",
    [LISELI_SOURCE_NAME,LISELI_SOURCE_URL,LISELI_SOURCE_LICENSE,LISELI_TOTAL_ROWS,req.user.id]
  );
  const job = created[0];
  await db.logActivity("Liseli 7-language row import #" + job.id + " started by " + req.user.name, "sky");
  setImmediate(() => runLiseliJob(job.id));
  res.status(202).json({ success:true, job });
}));

app.get("/admin/dictionary/import-liseli/status", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const id = Number(req.query.id);
  if (id) {
    const job = await getLiseliJob(id);
    if (!job) return res.status(404).json({ error:"Import job not found." });
    return res.json({ job });
  }
  const { rows } = await db.pool.query("SELECT * FROM dictionary_import_jobs ORDER BY id DESC LIMIT 1");
  res.json({ job:rows[0] || null });
}));

app.post("/admin/dictionary/import-liseli/pause", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const id = Number(req.body && req.body.id);
  const job = await getLiseliJob(id);
  if (!job) return res.status(404).json({ error:"Import job not found." });
  if (!["queued","running"].includes(job.status)) return res.status(400).json({ error:"Only a queued or running job can be paused." });
  res.json({ success:true, job:await updateLiseliJob(id,{status:"paused"}) });
}));

app.post("/admin/dictionary/import-liseli/resume", requireAuth, requireRole("admin"), asyncRoute(async (req, res) => {
  const id = Number(req.body && req.body.id);
  const job = await getLiseliJob(id);
  if (!job) return res.status(404).json({ error:"Import job not found." });
  if (job.status !== "paused") return res.status(400).json({ error:"Only a paused job can be resumed." });
  const updated = await updateLiseliJob(id,{status:"queued",error_message:null});
  setImmediate(() => runLiseliJob(id));
  res.json({ success:true, job:updated });
}));

async function resumeLiseliJobAfterStartup() {
  const { rows } = await db.pool.query("SELECT id FROM dictionary_import_jobs WHERE status IN ('queued','running') ORDER BY id DESC LIMIT 1");
  if (rows[0]) setTimeout(() => runLiseliJob(rows[0].id), 1500);
}
/* ══════════════════════════════════════════
   404 + GLOBAL ERROR HANDLER + STARTUP
══════════════════════════════════════════ */
app.use((req, res) => res.status(404).json({ error: "Not found." }));

// Backstop for anything asyncRoute's per-route try/catch can't reach —
// mainly malformed JSON bodies, which express.json() rejects synchronously
// before a route handler ever runs. Without this, Express's own default
// error handler would return a non-JSON response (and expose a stack trace
// outside production mode), breaking every client's expectation of a
// consistent {error:"..."} shape. Must be defined last, with 4 arguments,
// for Express to recognize it as error-handling middleware.
app.use((err, req, res, next) => {
  console.error("[UNHANDLED_ERROR]", err.message);
  if (err.type === "entity.parse.failed" || err instanceof SyntaxError) {
    return res.status(400).json({ error: "Malformed request body." });
  }
  res.status(500).json({ error: "Server unavailable. Please try again shortly." });
});

const PORT = process.env.PORT || 3000;
db.initSchema()
  .then(() => {
    app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
    resumeLiseliJobAfterStartup().catch((err) => console.error("[LISELI_RESUME]", err));

    // Start the local Liseli pack import in a separate process so Render can
    // detect the web server immediately instead of waiting for the dictionary
    // import to finish. The importer uses its own database pool.
    const importer = spawn(process.execPath, ["liseli-local-import.js"], {
      cwd: process.cwd(),
      stdio: "inherit",
      env: process.env,
    });
    importer.on("error", (err) => console.error("[LISELI_LOCAL_IMPORTER]", err));
    importer.on("exit", (code, signal) => {
      console.log("[LISELI_LOCAL_IMPORTER_EXIT]", JSON.stringify({ code, signal }));
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database schema:", err);
    process.exit(1);
  });