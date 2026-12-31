import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import express from "express";
import { query } from "../../src/db.js";
import { createTestSite, createTestUser, closeDb } from "../helpers.js";
import { encryptSecret } from "../../src/services/crypto.js";
import { createMockSource } from "./helpers/mock-source.mjs";
import { registerSourceSyncRoutes } from "../../src/routes/agent-source-sync.js";
import { recordSync } from "../../src/services/source-sync/sync-state.js";
import { loadConfig, createSourceClient } from "../../src/services/source-sync/client.js";
import * as contactsMapper from "../../src/services/source-sync/mappers/contacts.js";
import { cloneContactsFromSibling } from "../../src/services/source-sync/clone-sibling.js";
import cloneContactsRouter from "../../src/routes/api-clone/contacts.js";

// Tracking ultimo sync note (db/168) + endpoint per-contatto:
//   GET  /api/agent/sites/:siteId/source-sync/contacts/:contactId/sync-status
//   POST /api/agent/sites/:siteId/source-sync/contacts/:contactId/sync

const suf = crypto.randomBytes(3).toString("hex");
const SRC_A = `src-single-a-${suf}`;
const SRC_NEW = `src-single-new-${suf}`;

function note(id, body, dateAdded = "2026-11-18T11:47:34.000Z") {
  return { id, body, authorType: "human", authorName: "Op", dateAdded };
}

async function setupConfig(siteId, mockUrl, { enabled = true, masterId = null } = {}) {
  await query(
    `INSERT INTO source_sync_config (site_id, enabled, base_url, location_id, token_enc, throttle_rps, daily_quota, budget_percent, shadow_daily_quota, sync_master_site_id)
     VALUES ($1, $2, $3, $4, $5, 100, 250000, 100, 0, $6)
     ON CONFLICT (site_id) DO UPDATE SET
       enabled = EXCLUDED.enabled, base_url = EXCLUDED.base_url, location_id = EXCLUDED.location_id,
       token_enc = EXCLUDED.token_enc, shadow_daily_quota = 0, sync_master_site_id = EXCLUDED.sync_master_site_id`,
    [siteId, enabled, mockUrl, `loc-single-${suf}`, encryptSecret("test-token"), masterId]
  );
}

async function insertContact(siteId, sourceId) {
  return (await query(
    `INSERT INTO contacts (site_id, source_id, email, tags, status, notes, created_at, updated_at)
     VALUES ($1, $2, $3, '{}', 'active', '', NOW(), NOW()) RETURNING id`,
    [siteId, sourceId, `single-${crypto.randomBytes(4).toString("hex")}@example.test`]
  )).rows[0];
}

describe("sync per singolo contatto + tracking note", () => {
  let site, other, slave, mock, server, base, user, userOther;
  let currentUser, fixture;

  before(async () => {
    site = await createTestSite("Single Contact Sync");
    other = await createTestSite("Single Contact Other");
    slave = await createTestSite("Single Contact Slave");
    user = { ...(await createTestUser(site.id, "admin")), agent: true };
    userOther = { ...(await createTestUser(other.id, "admin")), agent: true };
    currentUser = user;

    fixture = {
      contacts: [
        { id: SRC_A, email: `a-${suf}@example.test`, notes: [note("n-a1", "uno"), note("n-a2", "due")] },
        { id: SRC_NEW, email: `new-${suf}@example.test`, dateAdded: "2026-11-01T00:00:00.000Z", dateUpdated: "2026-11-01T00:00:00.000Z", notes: [note("n-new1", "nuova")] },
      ],
    };
    mock = await createMockSource(fixture);
    await setupConfig(site.id, mock.url);
    await setupConfig(slave.id, mock.url, { masterId: site.id });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = currentUser; next(); });
    const router = express.Router();
    registerSourceSyncRoutes(router);
    app.use(router);
    await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    await mock.close();
    const ids = [site.id, other.id, slave.id];
    await query("DELETE FROM contact_notes WHERE site_id = ANY($1)", [ids]);
    await query("DELETE FROM contacts WHERE site_id = ANY($1)", [ids]);
    await query("DELETE FROM source_sync_config WHERE site_id = ANY($1)", [ids]);
    await closeDb();
  });

  const post = (siteId, ref, body) => fetch(`${base}/api/agent/sites/${siteId}/source-sync/contacts/${ref}/sync`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}),
  });
  const status = (siteId, ref) => fetch(`${base}/api/agent/sites/${siteId}/source-sync/contacts/${ref}/sync-status`);

  let contactA;
  test("sync-status su contatto mai sincronizzato → syncedAt null, nessuna chiamata sorgente", async () => {
    contactA = await insertContact(site.id, SRC_A);
    const before = mock.calls.length;
    const res = await status(site.id, SRC_A);
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.notes.syncedAt, null);
    assert.equal(j.notes.localCount, 0);
    assert.equal(mock.calls.length, before, "solo DB, zero chiamate sorgente");
  });

  test("force: note nuove inserite, newSourceIds, tracking source=forced", async () => {
    const res = await post(site.id, SRC_A, { resources: ["notes"] });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.equal(j.notes.fetched, 2);
    assert.equal(j.notes.inserted, 2);
    assert.deepEqual([...j.notes.newSourceIds].sort(), ["n-a1", "n-a2"]);
    assert.equal(j.notes.source, "forced");
    assert.ok(j.notes.syncedAt);
    const rows = (await query("SELECT source_id, contact_id FROM contact_notes WHERE site_id = $1", [site.id])).rows;
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.contact_id === contactA.id));

    const st = await (await status(site.id, SRC_A)).json();
    assert.equal(st.notes.source, "forced");
    assert.equal(st.notes.count, 2);
    assert.equal(st.notes.localCount, 2);
    assert.ok(st.notes.ageSec >= 0 && st.notes.ageSec < 60);
  });

  test("idempotenza: seconda chiamata → inserted 0 e syncedAt avanza anche con 0 novità", async () => {
    const first = (await (await status(site.id, SRC_A)).json()).notes.syncedAt;
    await new Promise((r) => setTimeout(r, 15));
    const j = await (await post(site.id, SRC_A, { resources: ["notes"] })).json();
    assert.equal(j.notes.inserted, 0);
    assert.ok(new Date(j.notes.syncedAt) > new Date(first), "synced_at avanza");
    assert.equal((await query("SELECT 1 FROM contact_notes WHERE site_id = $1", [site.id])).rowCount, 2, "nessun duplicato");
  });

  test("nuova nota sul sorgente → il force la porta dentro", async () => {
    fixture.contacts.find((x) => x.id === SRC_A).notes.push(note("n-a3", "tre"));
    const j = await (await post(site.id, SRC_A, { resources: ["notes"] })).json();
    assert.deepEqual(j.notes.newSourceIds, ["n-a3"]);
  });

  test("id interno numerico equivale all'id sorgente", async () => {
    const j = await (await post(site.id, String(contactA.id), { resources: ["notes"] })).json();
    assert.equal(j.contact.sourceId, SRC_A);
    assert.equal(j.contact.id, contactA.id);
  });

  test("contatto assente nel CMS ma presente sul sorgente → creato", async () => {
    const res = await post(site.id, SRC_NEW, { resources: ["notes"] });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.contact.action, "created");
    assert.equal(j.notes.inserted, 1);
    assert.ok((await query("SELECT 1 FROM contacts WHERE site_id = $1 AND source_id = $2", [site.id, SRC_NEW])).rowCount === 1);
  });

  test("contatto assente ovunque → 404", async () => {
    const res = await post(site.id, "nonEsiste123", {});
    assert.equal(res.status, 404);
    assert.equal((await status(site.id, "nonEsiste123")).status, 404);
  });

  test("dryRun: zero scritture (note e stato invariati)", async () => {
    const c = await insertContact(site.id, `dry-${suf}`);
    fixture.contacts.push({ id: `dry-${suf}`, email: "dry@example.test", notes: [note("n-dry", "x")] });
    const j = await (await post(site.id, `dry-${suf}`, { resources: ["notes"], dryRun: true })).json();
    assert.equal(j.dryRun, true);
    assert.equal(j.notes.fetched, 1);
    assert.equal(j.notes.inserted, 0);
    assert.equal((await query("SELECT 1 FROM contact_notes WHERE contact_id = $1", [c.id])).rowCount, 0);
    assert.equal((await query("SELECT 1 FROM contact_sync_state WHERE contact_id = $1", [c.id])).rowCount, 0);
  });

  test("validazione: resources invalide e contactId non valido → 400", async () => {
    assert.equal((await post(site.id, SRC_A, { resources: ["bogus"] })).status, 400);
    assert.equal((await post(site.id, SRC_A, { resources: [] })).status, 400);
    assert.equal((await post(site.id, "a%2F..%2Fb", {})).status, 400);
  });

  test("utente di un altro sito → 403 (POST e GET)", async () => {
    currentUser = userOther;
    try {
      assert.equal((await post(site.id, SRC_A, {})).status, 403);
      assert.equal((await status(site.id, SRC_A)).status, 403);
    } finally { currentUser = user; }
  });

  test("sync disabilitato → 409", async () => {
    await query("UPDATE source_sync_config SET enabled = false WHERE site_id = $1", [site.id]);
    try {
      assert.equal((await post(site.id, SRC_A, {})).status, 409);
    } finally { await query("UPDATE source_sync_config SET enabled = true WHERE site_id = $1", [site.id]); }
  });

  test("sito slave → 409 con masterSiteId, zero chiamate sorgente", async () => {
    currentUser = { ...user, role: "superadmin" };
    try {
      const before = mock.calls.length;
      const res = await post(slave.id, SRC_A, {});
      assert.equal(res.status, 409);
      assert.equal((await res.json()).masterSiteId, site.id);
      assert.equal(mock.calls.length, before);
    } finally { currentUser = user; }
  });

  test("budget esaurito → 429", async () => {
    await query("UPDATE source_sync_config SET daily_quota = 1, budget_percent = 100, calls_count = 5, calls_date = (NOW() AT TIME ZONE 'UTC')::date WHERE site_id = $1", [site.id]);
    try {
      const res = await post(site.id, SRC_A, { resources: ["notes"] });
      assert.equal(res.status, 429);
    } finally {
      await query("UPDATE source_sync_config SET daily_quota = 250000, calls_count = 0 WHERE site_id = $1", [site.id]);
    }
  });

  test("recordSync: errore NON avanza synced_at e valorizza error; successo lo azzera", async () => {
    const c = await insertContact(site.id, `rec-${suf}`);
    await recordSync({ siteId: site.id, sourceId: `rec-${suf}`, resource: "notes", origin: "hunt", count: 3 });
    const t1 = (await query("SELECT synced_at FROM contact_sync_state WHERE contact_id = $1", [c.id])).rows[0].synced_at;
    await new Promise((r) => setTimeout(r, 15));
    await recordSync({ siteId: site.id, sourceId: `rec-${suf}`, resource: "notes", origin: "hunt", error: "boom" });
    let row = (await query("SELECT synced_at, error, item_count FROM contact_sync_state WHERE contact_id = $1", [c.id])).rows[0];
    assert.equal(row.synced_at.getTime(), t1.getTime());
    assert.equal(row.error, "boom");
    assert.equal(row.item_count, 3);
    await recordSync({ siteId: site.id, sourceId: `rec-${suf}`, resource: "notes", origin: "hunt", count: 4 });
    row = (await query("SELECT synced_at, error, item_count FROM contact_sync_state WHERE contact_id = $1", [c.id])).rows[0];
    assert.ok(row.synced_at > t1);
    assert.equal(row.error, null);
    assert.equal(row.item_count, 4);
  });

  test("sync periodico (syncForContacts) traccia source='hunt' e synced_at avanza anche con 0 note", async () => {
    const c = await insertContact(site.id, `hunt-${suf}`);
    fixture.contacts.push({ id: `hunt-${suf}`, email: "hunt@example.test", notes: [] });
    const cfg = await loadConfig(site.id);
    const stats = {};
    const ctx = {
      siteId: site.id, cfg, client: createSourceClient(cfg), dryRun: false, stats,
      addStat: (r, k, n = 1) => { stats[r] = stats[r] || {}; stats[r][k] = (stats[r][k] || 0) + n; },
      log: () => {}, knownContacts: new Set(),
    };
    await contactsMapper.syncForContacts(ctx, [`hunt-${suf}`]);
    const row = (await query("SELECT synced_at, source, item_count FROM contact_sync_state WHERE contact_id = $1 AND resource = 'notes'", [c.id])).rows[0];
    assert.equal(row.source, "hunt");
    assert.equal(row.item_count, 0);
    assert.ok(row.synced_at, "synced_at avanza anche con 0 note");
  });

  test("clone-sibling copia lo stato di sync note dal master", async () => {
    const m = await createTestSite("Clone State Master");
    const s = await createTestSite("Clone State Slave");
    try {
      const mc = await insertContact(m.id, `cs-${suf}`);
      await query("INSERT INTO contacts (site_id, source_id, email, tags, status, notes) SELECT $1, source_id, email, tags, status, notes FROM contacts WHERE id = $2", [s.id, mc.id]);
      await recordSync({ siteId: m.id, sourceId: `cs-${suf}`, resource: "notes", origin: "forced", count: 5 });
      const stats = {};
      await cloneContactsFromSibling({
        siteId: s.id, stats, knownContacts: new Set(), log: () => {},
        addStat: (r, k, n = 1) => { stats[r] = stats[r] || {}; stats[r][k] = (stats[r][k] || 0) + n; },
      }, m.id);
      const row = (await query(
        "SELECT st.source, st.item_count FROM contact_sync_state st JOIN contacts c ON c.id = st.contact_id WHERE c.site_id = $1 AND c.source_id = $2",
        [s.id, `cs-${suf}`]
      )).rows[0];
      assert.equal(row.source, "clone-sibling");
      assert.equal(row.item_count, 5);
    } finally {
      await query("DELETE FROM contacts WHERE site_id = ANY($1)", [[m.id, s.id]]);
    }
  });
  test("vhost clone (apicrm): GET sync-status e POST sync con tenant da sitekey, errori in formato {statusCode,message,reason}", async () => {
    const c = await insertContact(site.id, `src-clone-${suf}`);
    fixture.contacts.push({ id: `src-clone-${suf}`, email: `clone-${suf}@example.test`, notes: [note("n-cl1", "via apicrm")] });
    const capp = express();
    capp.use(express.json());
    capp.use((req, _res, next) => { req.tenant = { siteId: req.headers["x-test-site"] ? Number(req.headers["x-test-site"]) : site.id }; next(); });
    capp.use(cloneContactsRouter);
    capp.use((err, _req, res, _next) => res.status(err.status || 500).json({ message: err.message }));
    const cs = await new Promise((r) => { const sv = capp.listen(0, "127.0.0.1", () => r(sv)); });
    try {
      const cb = `http://127.0.0.1:${cs.address().port}`;
      const st0 = await (await fetch(`${cb}/contacts/src-clone-${suf}/sync-status`)).json();
      assert.equal(st0.notes.syncedAt, null);
      const res = await fetch(`${cb}/contacts/src-clone-${suf}/sync`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resources: ["notes"] }) });
      assert.equal(res.status, 200);
      const j = await res.json();
      assert.equal(j.ok, true);
      assert.deepEqual(j.notes.newSourceIds, ["n-cl1"]);
      const st1 = await (await fetch(`${cb}/contacts/src-clone-${suf}/sync-status`)).json();
      assert.ok(st1.notes.syncedAt);
      const nf = await fetch(`${cb}/contacts/nonesiste/sync`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(nf.status, 404);
      assert.equal((await nf.json()).statusCode, 404);
      const bad = await fetch(`${cb}/contacts/src-clone-${suf}/sync`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resources: ["x"] }) });
      assert.equal(bad.status, 400);
      const sl = await fetch(`${cb}/contacts/src-clone-${suf}/sync`, { method: "POST", headers: { "content-type": "application/json", "x-test-site": String(slave.id) }, body: "{}" });
      assert.equal(sl.status, 409);
      assert.equal((await sl.json()).masterSiteId, site.id);
    } finally {
      await new Promise((r) => cs.close(r));
    }
  });
});
