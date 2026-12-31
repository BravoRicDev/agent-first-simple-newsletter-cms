import { query } from "../../db.js";
import { logger } from "../logger.js";

// Tracciamento dell'ultimo sync per (contatto, risorsa figlia): db/168.
// Mai fatale: un errore di tracking non deve rompere il sync vero.
export async function recordSync({ siteId, sourceId, resource, origin, count = null, error = null }) {
  try {
    if (error) {
      await query(
        `INSERT INTO contact_sync_state (site_id, contact_id, resource, source, error, error_at)
         SELECT $1, c.id, $3, $4, $5, NOW() FROM contacts c WHERE c.site_id = $1 AND c.source_id = $2
         ON CONFLICT (contact_id, resource) DO UPDATE SET
           source = EXCLUDED.source, error = EXCLUDED.error, error_at = EXCLUDED.error_at`,
        [siteId, sourceId, resource, origin, String(error).slice(0, 500)]
      );
      return;
    }
    await query(
      `INSERT INTO contact_sync_state (site_id, contact_id, resource, synced_at, source, item_count, error, error_at)
       SELECT $1, c.id, $3, NOW(), $4, $5, NULL, NULL FROM contacts c WHERE c.site_id = $1 AND c.source_id = $2
       ON CONFLICT (contact_id, resource) DO UPDATE SET
         synced_at = EXCLUDED.synced_at, source = EXCLUDED.source, item_count = EXCLUDED.item_count,
         error = NULL, error_at = NULL`,
      [siteId, sourceId, resource, origin, count]
    );
  } catch (err) {
    logger.warn(`sync-state: tracking ${resource} fallito (site ${siteId}, contatto ${sourceId}): ${err.message}`);
  }
}

export const CONTACT_REF_RE = /^[A-Za-z0-9_-]{1,64}$/;

// :contactId accetta l'id sorgente oppure l'id interno numerico.
export async function resolveLocalContact(siteId, ref) {
  const r = String(ref ?? "").trim();
  if (!CONTACT_REF_RE.test(r)) return null;
  let row = (await query(
    "SELECT id, source_id, email FROM contacts WHERE site_id = $1 AND source_id = $2",
    [siteId, r]
  )).rows[0];
  if (!row && /^\d{1,9}$/.test(r)) {
    row = (await query(
      "SELECT id, source_id, email FROM contacts WHERE site_id = $1 AND id = $2",
      [siteId, parseInt(r, 10)]
    )).rows[0];
  }
  return row || null;
}

export async function getContactNotesState(siteId, contactId) {
  const st = (await query(
    "SELECT synced_at, source, item_count, error, error_at FROM contact_sync_state WHERE contact_id = $1 AND resource = 'notes'",
    [contactId]
  )).rows[0];
  const agg = (await query(
    "SELECT COUNT(*)::int AS n, MAX(created_at) AS latest FROM contact_notes WHERE site_id = $1 AND contact_id = $2",
    [siteId, contactId]
  )).rows[0];
  const syncedAt = st?.synced_at || null;
  return {
    syncedAt: syncedAt ? syncedAt.toISOString() : null,
    ageSec: syncedAt ? Math.max(0, Math.floor((Date.now() - syncedAt.getTime()) / 1000)) : null,
    source: st?.source || null,
    count: st?.item_count ?? null,
    error: st?.error || null,
    errorAt: st?.error_at ? st.error_at.toISOString() : null,
    localCount: agg.n,
    latestNoteAt: agg.latest ? agg.latest.toISOString() : null,
  };
}
