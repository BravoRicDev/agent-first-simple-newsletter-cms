import { query } from "../db.js";
import { encryptSecret } from "../services/crypto.js";
import { assertPublicHttpUrl } from "../services/ssrf.js";
import rateLimit from "express-rate-limit";
import { runSync, isRunning, syncSingleContact, SINGLE_CONTACT_RESOURCES } from "../services/source-sync/index.js";
import { CONTACT_REF_RE, resolveLocalContact, getContactNotesState } from "../services/source-sync/sync-state.js";
import { loadConfig } from "../services/source-sync/client.js";
import { canAccessSite, requireAgent } from "./agent-helpers.js";

// ─────────────────────────────────────────────────────────────────────────
// API agent — Source Sync (import dal CRM sorgente).
// Config con token CIFRATO write-only: mai in risposta, solo token_set.
// Docs: docs/SOURCE_SYNC_PLAN.md.
// ─────────────────────────────────────────────────────────────────────────

// Valida che base_url sia http(s) e pubblico (blocca loopback/private/
// link-local/metadata: previene SSRF verso la rete interna, incluso
// 169.254.169.254 dei metadati cloud). La validazione avviene al save time
// — cosí client.js resta minimal.
async function validateBaseUrl(baseUrl) {
  const url = String(baseUrl || "").trim();
  if (!url) return { valid: false, error: "baseUrl richiesto" };
  try {
    await assertPublicHttpUrl(url);
    return { valid: true };
  } catch (e) {
    return { valid: false, error: `baseUrl non pubblico/invalido: ${e.message}` };
  }
}

function maskConfig(row) {
  if (!row) return null;
  let pushEvents = row.push_events;
  if (typeof pushEvents === "string") {
    try { pushEvents = JSON.parse(pushEvents); } catch { pushEvents = ["contact", "opportunity"]; }
  }
  return {
    siteId: row.site_id,
    enabled: row.enabled,
    baseUrl: row.base_url,
    locationId: row.location_id,
    companyId: row.company_id,
    tokenSet: !!row.token_enc,
    matchByEmail: row.match_by_email,
    handleDeletes: row.handle_deletes,
    throttleRps: row.throttle_rps,
    dailyQuota: row.daily_quota,
    budgetPercent: row.budget_percent,
    minIntervalMinutes: row.min_interval_minutes,
    callsDate: row.calls_date,
    callsCount: row.calls_count,
    // Rapporto master/slave esplicito (db/129_sync_master_slave.sql):
    // null ⇒ master/standalone (chiama sempre il CRM sorgente reale);
    // <id> ⇒ slave che clona sempre dal master indicato. syncRole è una
    // derivazione comoda per il client (nessun campo di stato separato).
    syncMasterSiteId: row.sync_master_site_id ?? null,
    syncRole: row.sync_master_site_id ? "slave" : "master",
    // Push bidirezionale (CMS → CRM sorgente, opzionale per sito).
    pushEnabled: !!row.push_enabled,
    pushDirection: row.push_direction || "in",
    pushEvents: Array.isArray(pushEvents) ? pushEvents : ["contact", "opportunity"],
  };
}

export function registerSourceSyncRoutes(router) {
  // ── Config ────────────────────────────────────────────────────────────
  router.get("/api/agent/sites/:siteId/source-sync/config", requireAgent, async (req, res, next) => {
    try {
      const siteId = parseInt(req.params.siteId, 10);
      if (!(await canAccessSite(req.user, siteId))) {
        return res.status(403).json({ error: "Accesso negato" });
      }
      const r = await query("SELECT * FROM source_sync_config WHERE site_id = $1", [siteId]);
      res.json({ config: maskConfig(r.rows[0]) });
    } catch (err) { next(err); }
  });

  router.put("/api/agent/sites/:siteId/source-sync/config", requireAgent, async (req, res, next) => {
    try {
      const siteId = parseInt(req.params.siteId, 10);
      if (!(await canAccessSite(req.user, siteId))) {
        return res.status(403).json({ error: "Accesso negato" });
      }
      const b = req.body || {};

      // Valida base_url per SSRF
      if (b.baseUrl && b.baseUrl.trim().length > 0) {
        const validation = await validateBaseUrl(b.baseUrl);
        if (!validation.valid) {
          return res.status(400).json({ error: `baseUrl: ${validation.error}` });
        }
      }

      const current = (
        await query("SELECT * FROM source_sync_config WHERE site_id = $1", [siteId])
      ).rows[0];

      let tokenEnc = current?.token_enc || null;
      if (typeof b.token === "string" && b.token.length > 0) {
        tokenEnc = encryptSecret(b.token); // write-only: mai restituito
      }

      const val = (k, d) => (b[k] !== undefined ? b[k] : current ? current[d ?? k] : d);

      // Validate push fields (opzionali; default = solo import).
      let pushEvents = ["contact", "opportunity"];
      if (b.pushEvents !== undefined) {
        if (Array.isArray(b.pushEvents) && b.pushEvents.every((e) => ["contact", "opportunity"].includes(String(e)))) {
          pushEvents = b.pushEvents.map(String);
        } else {
          return res.status(400).json({ error: "pushEvents deve essere ['contact','opportunity'] o sottinsieme" });
        }
      }
      const pushDirection = ["in", "out", "bidirectional"].includes(b.pushDirection)
        ? b.pushDirection
        : String(val("pushDirection") || "in");

      // master/slave esplicito (db/129). syncMasterSiteId: null/"" ⇒ questo
      // sito diventa MASTER (sync reale); <id> ⇒ SLAVE di quel master. Il
      // master deve esistere, non essere sé stesso, non essere a sua volta
      // slave (no catene) e condividere lo stesso account/location (stesso
      // base_url+location_id) — altrimenti la clonazione copierebbe dati di
      // una location diversa. Se il campo non è presente nel body, resta
      // invariato (COALESCE-like: riusiamo il valore corrente).
      let syncMasterSiteId = current ? current.sync_master_site_id ?? null : null;
      if (b.syncMasterSiteId !== undefined) {
        if (b.syncMasterSiteId === null || b.syncMasterSiteId === "") {
          syncMasterSiteId = null;
        } else {
          const masterId = parseInt(b.syncMasterSiteId, 10);
          if (!Number.isFinite(masterId) || masterId <= 0) {
            return res.status(400).json({ error: "syncMasterSiteId deve essere null o un id di sito positivo" });
          }
          if (masterId === siteId) {
            return res.status(400).json({ error: "un sito non può essere master di sé stesso" });
          }
          const master = (
            await query(
              "SELECT sync_master_site_id, base_url, location_id FROM source_sync_config WHERE site_id = $1",
              [masterId]
            )
          ).rows[0];
          if (!master) {
            return res.status(400).json({ error: "master non trovato: quel sito non ha una config source-sync" });
          }
          if (master.sync_master_site_id !== null) {
            return res.status(400).json({ error: "catene non supportate: il master indicato è a sua volta uno slave" });
          }
          const baseUrl = String(val("baseUrl") || "");
          const locationId = String(val("locationId") || "");
          if (master.base_url !== baseUrl || master.location_id !== locationId) {
            return res.status(400).json({ error: "master/slave devono condividere lo stesso base_url+location_id (stesso account sorgente)" });
          }
          syncMasterSiteId = masterId;
        }
      }

      await query(
        `INSERT INTO source_sync_config
           (site_id, enabled, base_url, location_id, company_id, token_enc, match_by_email,
            handle_deletes, throttle_rps, daily_quota, budget_percent, min_interval_minutes,
            push_enabled, push_direction, push_events, sync_master_site_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (site_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           base_url = EXCLUDED.base_url,
           location_id = EXCLUDED.location_id,
           company_id = EXCLUDED.company_id,
           token_enc = COALESCE(EXCLUDED.token_enc, source_sync_config.token_enc),
           match_by_email = EXCLUDED.match_by_email,
           handle_deletes = EXCLUDED.handle_deletes,
           throttle_rps = EXCLUDED.throttle_rps,
           daily_quota = EXCLUDED.daily_quota,
           budget_percent = EXCLUDED.budget_percent,
           min_interval_minutes = EXCLUDED.min_interval_minutes,
           push_enabled = EXCLUDED.push_enabled,
           push_direction = EXCLUDED.push_direction,
           push_events = EXCLUDED.push_events,
           sync_master_site_id = EXCLUDED.sync_master_site_id,
           updated_at = NOW()`,
        [
          siteId,
          !!val("enabled"),
          String(val("baseUrl") || ""),
          String(val("locationId") || ""),
          String(val("companyId") || ""),
          tokenEnc,
          val("matchByEmail") !== false,
          val("handleDeletes") === true,
          Math.max(1, parseInt(val("throttleRps"), 10) || 8),
          Math.max(1000, parseInt(val("dailyQuota"), 10) || 250000),
          Math.min(100, Math.max(1, parseInt(val("budgetPercent"), 10) || 30)),
          Math.max(1, parseInt(val("minIntervalMinutes"), 10) || 15),
          b.pushEnabled !== undefined ? b.pushEnabled === true : val("pushEnabled") === true,
          pushDirection,
          JSON.stringify(pushEvents.slice(0, 10)),
          syncMasterSiteId,
        ]
      );
      const fresh = (
        await query("SELECT * FROM source_sync_config WHERE site_id = $1", [siteId])
      ).rows[0];
      res.json({ config: maskConfig(fresh) });
    } catch (err) { next(err); }
  });

  // ── Trigger manuale (background): risponde subito con started ─────────
  router.post("/api/agent/sites/:siteId/source-sync/run", requireAgent, async (req, res, next) => {
    try {
      const siteId = parseInt(req.params.siteId, 10);
      if (!(await canAccessSite(req.user, siteId))) {
        return res.status(403).json({ error: "Accesso negato" });
      }
      if (await isRunning(siteId)) {
        return res.status(409).json({ error: "Sync già in corso" });
      }
      const resources = Array.isArray(req.body?.resources) ? req.body.resources : null;
      const dryRun = req.body?.dryRun === true;
      runSync(siteId, { resources, dryRun }).catch(() => {});
      res.json({ started: true });
    } catch (err) { next(err); }
  });

  // ── Sync per singolo contatto ─────────────────────────────────────────
  // :contactId = id sorgente oppure id interno numerico.
  router.get("/api/agent/sites/:siteId/source-sync/contacts/:contactId/sync-status", requireAgent, async (req, res, next) => {
    try {
      const siteId = parseInt(req.params.siteId, 10);
      if (!(await canAccessSite(req.user, siteId))) {
        return res.status(403).json({ error: "Accesso negato" });
      }
      if (!CONTACT_REF_RE.test(String(req.params.contactId))) {
        return res.status(400).json({ error: "contactId non valido" });
      }
      const contact = await resolveLocalContact(siteId, req.params.contactId);
      if (!contact) return res.status(404).json({ error: "Contatto non trovato" });
      res.json({
        siteId,
        contact: { id: contact.id, sourceId: contact.source_id || null },
        notes: await getContactNotesState(siteId, contact.id),
      });
    } catch (err) { next(err); }
  });

  const singleContactLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    keyGenerator: (req) => `u${req.user?.id ?? "anon"}`,
    message: { error: "Troppe richieste di sync per contatto, riprova tra poco" },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
  });

  const SINGLE_SYNC_ERRORS = {
    invalid_contact_id: [400, "contactId non valido"],
    not_enabled: [409, "source-sync non abilitato per questo sito"],
    master_disabled: [409, "master non disponibile: sync saltato"],
    already_running: [409, "Sync di questo contatto già in corso"],
    not_linked: [422, "Contatto locale non collegato al sorgente (nessun source_id)"],
    not_found: [404, "Contatto non trovato"],
    budget_exhausted: [429, "Budget API sorgente esaurito"],
  };

  router.post("/api/agent/sites/:siteId/source-sync/contacts/:contactId/sync", requireAgent, singleContactLimiter, async (req, res, next) => {
    try {
      const siteId = parseInt(req.params.siteId, 10);
      if (!(await canAccessSite(req.user, siteId))) {
        return res.status(403).json({ error: "Accesso negato" });
      }
      let resources = null;
      if (req.body?.resources !== undefined) {
        const r = req.body.resources;
        if (!Array.isArray(r) || !r.length || !r.every((x) => SINGLE_CONTACT_RESOURCES.includes(x))) {
          return res.status(400).json({ error: `resources deve essere un sottoinsieme non vuoto di ${JSON.stringify(SINGLE_CONTACT_RESOURCES)}` });
        }
        resources = r;
      }
      const dryRun = req.body?.dryRun === true;
      const out = await syncSingleContact(siteId, req.params.contactId, { resources, dryRun });
      if (out.reason === "slave") {
        return res.status(409).json({ error: "Sito slave: sincronizzare il master", masterSiteId: out.masterSiteId });
      }
      if (!out.ok && out.reason) {
        const [status, error] = SINGLE_SYNC_ERRORS[out.reason] || [500, out.reason];
        return res.status(status).json({ error, reason: out.reason, ...(out.message ? { message: out.message } : {}) });
      }
      res.json(out);
    } catch (err) { next(err); }
  });

  router.post("/api/agent/sites/:siteId/source-sync/stop-waiting", requireAgent, async (req, res, next) => {
    try {
      const siteId = parseInt(req.params.siteId, 10);
      if (!(await canAccessSite(req.user, siteId))) {
        return res.status(403).json({ error: "Accesso negato" });
      }
      res.json({ running: await isRunning(siteId) });
    } catch (err) { next(err); }
  });

  // ── Runs + budget ─────────────────────────────────────────────────────
  router.get("/api/agent/sites/:siteId/source-sync/runs", requireAgent, async (req, res, next) => {
    try {
      const siteId = parseInt(req.params.siteId, 10);
      if (!(await canAccessSite(req.user, siteId))) {
        return res.status(403).json({ error: "Accesso negato" });
      }
      const limit = Math.min(50, parseInt(req.query.limit, 10) || 10);
      const runs = (
        await query(
          `SELECT id, mode, resources, status, started_at, finished_at, stats, errors
             FROM source_sync_runs WHERE site_id = $1
            ORDER BY started_at DESC LIMIT $2`,
          [siteId, limit]
        )
      ).rows;
      const state = (
        await query("SELECT * FROM source_sync_state WHERE site_id = $1", [siteId])
      ).rows;
      res.json({ runs, state });
    } catch (err) { next(err); }
  });

  router.get("/api/agent/sites/:siteId/source-sync/budget", requireAgent, async (req, res, next) => {
    try {
      const siteId = parseInt(req.params.siteId, 10);
      if (!(await canAccessSite(req.user, siteId))) {
        return res.status(403).json({ error: "Accesso negato" });
      }
      const cfgRow = await loadConfig(siteId);
      if (!cfgRow) return res.json({ budget: null });
      const budgetMax = Math.floor((cfgRow.daily_quota * cfgRow.budget_percent) / 100);
      const sameDay =
        cfgRow.calls_date &&
        new Date(cfgRow.calls_date).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10);
      res.json({
        budget: {
          date: cfgRow.calls_date,
          callsToday: sameDay ? cfgRow.calls_count : 0,
          max: budgetMax,
          remaining: Math.max(0, budgetMax - (sameDay ? cfgRow.calls_count : 0)),
        },
      });
    } catch (err) { next(err); }
  });
}
