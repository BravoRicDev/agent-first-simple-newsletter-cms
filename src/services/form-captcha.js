import crypto from "node:crypto";
import { query } from "../db.js";
import config from "../config.js";

// ─────────────────────────────────────────────────────────────────────────
// Captcha proof-of-work per singolo form (colonna forms.captcha, default
// false). Nessun servizio esterno, nessun cookie, nessuna chiave da
// configurare.
//
// Il server firma una challenge legata a sito+form e con scadenza; il browser
// (public/captcha/client.js) deve trovare, per ciascuno dei PUZZLES
// sotto-problemi, un numero n tale che sha256("<nonce>.<i>.<n>") inizi con
// BITS bit a zero. La challenge non viene salvata: la firma basta a
// riconoscerla. Si salva solo il nonce già speso (monouso, anche multi-nodo).
//
// Più sotto-problemi piccoli invece di uno grande: stesso costo medio, ma
// tempo di attesa molto più regolare per il visitatore.
// ─────────────────────────────────────────────────────────────────────────

export const CAPTCHA_FIELD = "cms_captcha";
const PUZZLES = 8;
const BITS = 14;
const TTL_SECONDS = 600;

const TOKEN_RE = /^(\d{10})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43}):(\d{1,10}(?:,\d{1,10})*)$/;

// Chiave derivata: JWT_SECRET è già obbligatorio e condiviso tra i nodi.
function sign(siteId, formSlug, exp, nonce) {
  const key = crypto.createHmac("sha256", config.jwtSecret).update("form-captcha:v1").digest();
  return crypto.createHmac("sha256", key)
    .update(JSON.stringify([Number(siteId), String(formSlug), Number(exp), nonce, PUZZLES, BITS]))
    .digest("base64url");
}

export function createChallenge(siteId, formSlug, { ttlSeconds = TTL_SECONDS } = {}) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const nonce = crypto.randomBytes(16).toString("base64url");
  return {
    challenge: `${exp}.${nonce}.${sign(siteId, formSlug, exp, nonce)}`,
    puzzles: PUZZLES,
    bits: BITS,
    expires_in: ttlSeconds,
  };
}

// Ritorna null se la soluzione è valida (e la consuma), altrimenti il motivo:
// "required" | "invalid" | "expired" | "replayed".
export async function verifySolution(siteId, formSlug, token) {
  if (typeof token !== "string" || !token) return "required";
  const m = TOKEN_RE.exec(token);
  if (!m) return "invalid";
  const [, exp, nonce, sig, solution] = m;

  const expected = Buffer.from(sign(siteId, formSlug, exp, nonce));
  if (!crypto.timingSafeEqual(expected, Buffer.from(sig))) return "invalid";
  if (Number(exp) * 1000 <= Date.now()) return "expired";

  const numbers = solution.split(",");
  if (numbers.length !== PUZZLES) return "invalid";
  for (let i = 0; i < PUZZLES; i++) {
    const hash = crypto.createHash("sha256").update(`${nonce}.${i}.${numbers[i]}`).digest();
    if (hash.readUInt32BE(0) >>> (32 - BITS) !== 0) return "invalid";
  }

  // Atomico: di due richieste concorrenti con la stessa soluzione ne passa una.
  const used = await query(
    `INSERT INTO form_captcha_used (nonce, expires_at) VALUES ($1, to_timestamp($2::bigint))
     ON CONFLICT (nonce) DO NOTHING RETURNING nonce`,
    [nonce, exp]
  );
  if (used.rows.length === 0) return "replayed";
  query("DELETE FROM form_captcha_used WHERE expires_at < NOW() - INTERVAL '1 minute'").catch(() => {});
  return null;
}
