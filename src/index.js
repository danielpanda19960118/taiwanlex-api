// TaiwanLex Acceptance Desk API — Cloudflare Worker (also runs in Node 18+ for tests).
// Hosted subset: all 5,489 idiom headwords (verbatim zhuyin/pinyin/register/usage),
// all 161,182 revised-dictionary headwords, 40 original mainlandism rules +
// 40 original English glosses. Full verbatim entries (definitions, 典源, 書證,
// revised readings/definitions) are in the offline pack, not this edge bundle.
// MOE dictionary text: CC BY-ND 3.0 Taiwan, verbatim, unmodified. Independent
// product; not affiliated with or endorsed by Taiwan's Ministry of Education.
import { ORIGINAL } from "./original.js";
// Counts are constants so /health works before data load; verified by tests.
const IDIOM_COUNT = 5489;
const HEADWORD_COUNT = 161182;

const VERSION = "1.0.0";
const ATTRIBUTION =
  "中華民國教育部（Ministry of Education, R.O.C.）。《成語典》（版本編號：dict_idioms_2020_20260929）http://dict.idioms.moe.edu.tw/ ；" +
  "《重編國語辭典修訂本》（版本編號：dict_revised_2015_20260929）http://dict.revised.moe.edu.tw/ " +
  "CC BY-ND 3.0 Taiwan (https://creativecommons.org/licenses/by-nd/3.0/tw/), entries reproduced verbatim, unmodified.";
const LIMITS =
  "Pre-screen QA aid. Dictionary evidence is verbatim MOE public-license text; flags/glosses are original analysis. " +
  "Hosted API carries idiom register/usage + all headwords; full definitions are in the offline pack. " +
  "Not an official MOE/TOCFL service; final acceptance is a human editorial decision.";
const MAX_TEXT = 20000;

let dataPromise = null;
async function gunzipB64(b64) {
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}
async function loadBlobs(env) {
  // Deployed via connector: data.js module is omitted, blobs live in KV chunks.
  if (env && env.TAIWANLEX_DATA) {
    const manifest = JSON.parse(await env.TAIWANLEX_DATA.get("manifest"));
    const read = async (prefix, n) =>
      (await Promise.all(Array.from({ length: n }, (_, i) => env.TAIWANLEX_DATA.get(`${prefix}:${i}`)))).join("");
    return [await read("idioms", manifest.idiom_chunks), await read("headwords", manifest.head_chunks)];
  }
  const m = await import("./data.js");
  return [m.IDIOMS_GZ_B64, m.HEADWORDS_GZ_B64];
}
function loadData(env) {
  if (!dataPromise) {
    dataPromise = (async () => {
      const [idiomsB64, headwordsB64] = await loadBlobs(env);
      const [idiomText, headText] = await Promise.all([gunzipB64(idiomsB64), gunzipB64(headwordsB64)]);
      const idioms = new Map();
      for (const line of idiomText.split("\n")) {
        const [head, zhuyin, pinyin, register, usage] = line.split("\t");
        if (head && !idioms.has(head)) idioms.set(head, { head, zhuyin, pinyin, register, usage });
      }
      const headwords = headText.split("\n").filter(Boolean);
      return { idioms, headwords, headwordSet: new Set(headwords) };
    })();
  }
  return dataPromise;
}

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });

function authorized(request, env) {
  const apiKey = env && env.API_KEY;
  const proxySecret = env && env.RAPIDAPI_PROXY_SECRET;
  if (!apiKey && !proxySecret) return true; // open until secrets are set (see DEPLOY.md)
  if (apiKey && request.headers.get("x-api-key") === apiKey) return true;
  if (proxySecret && request.headers.get("x-rapidapi-proxy-secret") === proxySecret) return true;
  return false;
}

export async function audit(text, env) {
  const { idioms, headwordSet } = await loadData(env);
  const foundIdioms = [];
  for (const [head, e] of idioms) {
    if (head.length >= 3 && text.includes(head)) {
      foundIdioms.push({
        idiom: head, zhuyin: e.zhuyin || null, pinyin: e.pinyin || null,
        register_note_verbatim: e.register || null,
        usage_category_verbatim: e.usage || null,
        original_english_gloss: ORIGINAL.english_glosses[head] || null,
      });
    }
  }
  const mainland = Object.entries(ORIGINAL.mainlandisms)
    .filter(([k]) => text.includes(k))
    .map(([k, v]) => ({ found: k, taiwan_preferred: v.tw, note_en: v.note }));
  const words = new Map();
  let unmatched = 0;
  for (let i = 0; i < text.length;) {
    let matched = null;
    for (let L = Math.min(6, text.length - i); L >= 2; L--) {
      const cand = text.slice(i, i + L);
      if (headwordSet.has(cand)) { matched = cand; break; }
    }
    if (matched) { words.set(matched, (words.get(matched) || 0) + 1); i += matched.length; }
    else { if (/[\u4e00-\u9fff]/.test(text[i])) unmatched++; i++; }
  }
  const total = [...words.values()].reduce((a, b) => a + b, 0);
  return {
    characters: text.length,
    idioms_used: foundIdioms,
    idiom_count: foundIdioms.length,
    mainlandism_flags_original_analysis: mainland,
    vocabulary: {
      matched_word_tokens: total, unique_words: words.size, unmatched_cjk_chars: unmatched,
      top_words: [...words.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20),
    },
    verdict: mainland.length ? "review" : "no mainlandism flag; human sign-off still required",
    attribution: ATTRIBUTION, limits: LIMITS,
  };
}

export async function lookup(word, env) {
  const { idioms, headwordSet } = await loadData(env);
  const e = idioms.get(word);
  return {
    term: word,
    found: Boolean(e) || headwordSet.has(word),
    idiom_entry: e ? {
      headword: e.head, zhuyin: e.zhuyin || null, pinyin: e.pinyin || null,
      register_note_verbatim: e.register || null, usage_category_verbatim: e.usage || null,
    } : null,
    in_revised_dictionary_headwords: headwordSet.has(word),
    original_english_gloss: ORIGINAL.english_glosses[word] || null,
    note: "Hosted subset: idiom register/usage verbatim; full definitions/readings in offline pack.",
    attribution: ATTRIBUTION, limits: LIMITS,
  };
}

export async function search(q, limit = 20, env) {
  const { idioms, headwords } = await loadData(env);
  const lim = Math.min(Math.max(limit || 20, 1), 100);
  const matches = [];
  for (const h of idioms.keys()) { if (h.includes(q)) matches.push(h); if (matches.length >= lim) break; }
  if (matches.length < lim) {
    const seen = new Set(matches);
    for (const h of headwords) {
      if (h.includes(q) && !seen.has(h)) { matches.push(h); if (matches.length >= lim) break; }
    }
  }
  return { fragment: q, matches, attribution: ATTRIBUTION };
}

const DOCS = {
  name: "TaiwanLex Acceptance Desk API", version: VERSION,
  description: "Document-level zh-TW (Taiwan Traditional Chinese) manuscript/localization QA: mainlandism flags, idiom register checks, vocabulary load.",
  endpoints: {
    "GET /health": "service + dataset counts",
    "POST /audit": "{text} (max 20000 chars) -> mainlandism flags, idiom register flags, vocab stats",
    "GET /lookup?word=": "idiom entry (zhuyin/pinyin/register verbatim) + revised-dictionary headword presence",
    "GET /search?q=&limit=": "headword substring search over idioms + revised dictionary headwords",
  },
  hosted_subset: `${IDIOM_COUNT} idiom headwords with verbatim register/usage; ${HEADWORD_COUNT} revised headwords; 40 mainlandism rules; 40 English glosses. Full verbatim definitions in offline pack.`,
  attribution: ATTRIBUTION, limits: LIMITS,
  support: "danielenglish19960118@gmail.com",
};

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (path === "/health") {
      return json({ ok: true, service: "taiwanlex-acceptance-desk-api", version: VERSION,
        idiom_headwords: IDIOM_COUNT, dictionary_headwords: HEADWORD_COUNT,
        mainlandism_rules: Object.keys(ORIGINAL.mainlandisms).length,
        english_glosses: Object.keys(ORIGINAL.english_glosses).length,
        auth_configured: Boolean(env.API_KEY || env.RAPIDAPI_PROXY_SECRET),
        attribution: ATTRIBUTION });
    }
    if (path === "/" || path === "/docs") return json(DOCS);
    if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
    try {
      if (path === "/audit" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        const text = body && typeof body.text === "string" ? body.text : "";
        if (!text) return json({ error: "POST {text} required" }, 400);
        if (text.length > MAX_TEXT) return json({ error: `text max ${MAX_TEXT} characters` }, 413);
        return json(await audit(text, env));
      }
      if (path === "/lookup" && request.method === "GET") {
        const word = url.searchParams.get("word") || "";
        if (!word) return json({ error: "?word= required" }, 400);
        return json(await lookup(word, env));
      }
      if (path === "/search" && request.method === "GET") {
        const q = url.searchParams.get("q") || "";
        if (!q) return json({ error: "?q= required" }, 400);
        return json(await search(q, Number(url.searchParams.get("limit")) || 20, env));
      }
      return json({ error: "not found", endpoints: Object.keys(DOCS.endpoints) }, 404);
    } catch (err) {
      return json({ error: "internal", detail: String(err && err.message || err) }, 500);
    }
  },
};
