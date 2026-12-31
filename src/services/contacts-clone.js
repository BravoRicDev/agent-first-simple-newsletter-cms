import { query } from "../db.js";
import { emitContactEvent } from "./events.js";
import { getExternalId, findByAnyId, publicId } from "./external-ids.js";
import { getCustomValues, setCustomValues, mergeCustomValues } from "./custom-values.js";
import { logger } from "./logger.js";
import { recordSync } from "./source-sync/sync-state.js";
import { recordComparison, isPassthroughActive, compareGhlSubset } from "./ghl-parity.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

// Allowlist colonne ordinabili per /contacts/search: mappa il campo esposto
// (stile sorgente, camelCase) sulla colonna reale QUALIFICATA della query (alias
// c = contacts). field e direction NON vengono mai interpolati direttamente
// in SQL: solo costanti presenti qui e solo "ASC"/"DESC", così non c'è
// superficie di injection. Colonne verificate nello schema `contacts`
// (db/025_contacts.sql): created_at / updated_at.
const SORTABLE_COLUMNS = {
  dateAdded: "c.created_at",
  dateUpdated: "c.updated_at",
};

// Costruttori di condizione per /contacts/search (POST body.filters, array
// stile sorgente [{ field, operator, value }]). Chiave = "field:operator": SOLO
// le combinazioni esplicitamente presenti qui sono supportate — niente
// fallback generico che assembla SQL da field/operator arbitrari (rischio
// sia di injection sia, più semplice da centrare per sbaglio, di query
// con tipi incompatibili: es. confrontare c.id, integer, con una stringa
// avrebbe fatto fallire l'INTERA ricerca con un errore Postgres invece di
// limitarsi a ignorare il filtro non supportato). Una combinazione non
// presente qui viene semplicemente ignorata, stessa politica già usata da
// buildOrderBy sopra per i campi di sort non riconosciuti.
const FILTER_BUILDERS = {
  "email:eq": {
    joinRequired: false,
    sql: (ph) => `LOWER(c.email) = LOWER(${ph})`,
    normalize: (v) => normalizeEmail(v),
  },
  // phone/firstName sono salvati come "custom values" di profilo (stessa
  // tabella/colonna JSONB usata da createContact/updateContact per
  // firstName/lastName/phone/ecc., vedi contact_custom_values più sotto).
  "phone:eq": {
    joinRequired: true,
    sql: (ph) => `(cv.values->>'phone') = ${ph}`,
    normalize: (v) => v,
  },
  "firstNameLowerCase:contains": {
    joinRequired: true,
    // Autoritativo: il raw sorgente persistito dal sync (db/130), quando
    // presente. Fallback sul firstName locale (contact_custom_values) per
    // i contatti creati/aggiornati via clone-API e non ancora ri-passati
    // dal sync, o mai sincronizzati da sorgente.
    sql: (ph) =>
      `(LOWER(c.source_contact_raw->>'firstNameLowerCase') ILIKE '%' || LOWER(${ph}) || '%' ` +
      `OR LOWER(cv.values->>'firstName') ILIKE '%' || LOWER(${ph}) || '%')`,
    normalize: (v) => v,
  },
};

// Costruisce l'ORDER BY dall'array sort stile sorgente [{ field, direction }].
// Entry con field fuori allowlist o direction non "asc"/"desc" vengono
// ignorate; se nessuno sort valido resta, si ricade sul default storico
// "c.id DESC" (così GET /contacts — che non manda mai sort — è invariato).
function buildOrderBy(sort) {
  if (!Array.isArray(sort) || sort.length === 0) return "c.id DESC";
  const clauses = [];
  for (const entry of sort) {
    const col = SORTABLE_COLUMNS[entry?.field];
    if (!col) continue;
    const dir = typeof entry?.direction === "string" ? entry.direction.toLowerCase() : "";
    if (dir !== "asc" && dir !== "desc") continue;
    clauses.push(`${col} ${dir.toUpperCase()}`);
  }
  return clauses.length > 0 ? clauses.join(", ") : "c.id DESC";
}

// Costruisce le clausole WHERE aggiuntive dall'array filters stile sorgente
// [{ field, operator, value }] usando FILTER_BUILDERS (sopra). Placeholder
// $N a partire da startIdx: il chiamante deve poi accodare `params` al
// proprio array e proseguire il conteggio da `nextIdx`, così l'intera
// query (filtri + query/tag/email + paginazione) usa UNA sola sequenza di
// indici coerente con l'array parametri — niente riordino a posteriori.
function buildFilterWhere(filters, startIdx) {
  if (!Array.isArray(filters) || filters.length === 0) {
    return { whereSql: "", joinSql: "", params: [], nextIdx: startIdx };
  }
  const clauses = [];
  const params = [];
  let joinSql = "";
  let idx = startIdx;

  for (const f of filters) {
    const field = f?.field;
    const operator = f?.operator;
    const value = f?.value;
    if (!field || !operator || value === undefined || value === null) continue;
    if (typeof value !== "string" && typeof value !== "number") continue;
    const builder = FILTER_BUILDERS[`${field}:${operator}`];
    if (!builder) continue; // combinazione non supportata: filtro ignorato, non un errore

    if (builder.joinRequired && !joinSql) {
      joinSql = "LEFT JOIN contact_custom_values cv ON cv.contact_id = c.id AND cv.object_key = 'contact' AND cv.site_id = c.site_id";
    }

    const ph = `$${idx}`;
    clauses.push(builder.sql(ph));
    params.push(builder.normalize(value));
    idx++;
  }

  return { whereSql: clauses.join(" AND "), joinSql, params, nextIdx: idx };
}

// Chiavi che NON sono custom field sorgente: profilo + campi top-level del contatto.
// Vanno escluse dall'array customFields (in sorgente sono campi separati, non custom).
const NON_CUSTOM_KEYS = new Set([
  "name", "firstName", "lastName", "phone", "companyName", "website",
  "address", "address1", "city", "state", "postalCode", "country", "timezone",
]);

// Risolve un field_key a partire da un id o key passata in ingresso.
// Query su custom_fields WHERE site_id=$1 AND object_key='contact' AND active=true
// AND (source_id=$2 OR external_id::text=$2 OR field_key=$2), ritorna field_key
// se trovato altrimenti null.
async function resolveCustomFieldKey(siteId, idOrKey) {
  const rows = (await query(
    "SELECT field_key FROM custom_fields WHERE site_id = $1 AND object_key = 'contact' AND active = true AND (source_id = $2 OR external_id::text = $2 OR field_key = $2)",
    [siteId, idOrKey]
  )).rows;
  return rows.length > 0 ? rows[0].field_key : null;
}

// Costruisce customFields nello SHAPE REALE di sorgente: [{ id, value }] dove id è il
// source_id VERO del custom field (non il nostro UUID external_id — era il bug: si
// usava external_id e si aggiungevano key/field_value, campi che in sorgente non
// esistono). Per un campo sincronizzato source_id è sempre valorizzato; fallback a
// external_id solo per definizioni locali mai sincronizzate (assenti in sorgente).
function buildCustomFields(customValues = {}, customFieldDefs = []) {
  const map = new Map(customFieldDefs.map((f) => [f.field_key, f]));
  const out = [];
  for (const [k, v] of Object.entries(customValues || {})) {
    if (NON_CUSTOM_KEYS.has(k)) continue;
    const def = map.get(k);
    if (!def) continue;
    out.push({ id: def.source_id || def.external_id, value: v });
  }
  return out;
}

// row.source_contact_raw è JSONB (pg lo restituisce già oggetto); tollera anche
// una stringa e l'assenza (riga non ancora ri-sincronizzata).
function parseRaw(v) {
  if (!v) return {};
  if (typeof v === "string") { try { return JSON.parse(v) || {}; } catch { return {}; } }
  return typeof v === "object" ? v : {};
}
// Stringa: null se vuota/assente (sorgente usa null, non "").
function nn(v) { return v === "" || v === undefined || v === null ? null : v; }
// Prendi dal raw (autoritativo, mirror sorgente) se la chiave c'è; altrimenti fallback.
function pick(raw, key, fallback) {
  return raw && Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : fallback;
}

export async function serializeContact(row, customValues = {}, customFieldDefs = []) {
  if (!row) return null;

  const generatedExtId = await getExternalId("contacts", row.id);
  const id = publicId(row) || generatedExtId;

  // Profilo contatto (name, firstName, lastName, phone, companyName, website).
  const profile = {
    firstName: customValues.firstName ?? "",
    lastName: customValues.lastName ?? "",
    phone: customValues.phone ?? "",
    companyName: customValues.companyName ?? "",
    website: customValues.website ?? "",
  };

  // Custom field nello shape reale di sorgente: [{ id: <source_id>, value }].
  const customFieldsArray = buildCustomFields(customValues, customFieldDefs);

  return {
    id: id,
    locationId: row.location_external_id || null,
    firstName: profile.firstName,
    lastName: profile.lastName,
    companyName: profile.companyName,
    phone: profile.phone,
    email: row.email,
    address1: customValues.address1 ?? "",
    city: customValues.city ?? "",
    state: customValues.state ?? "",
    postalCode: customValues.postalCode ?? "",
    country: customValues.country ?? "",
    website: profile.website,
    timezone: customValues.timezone ?? "",
    tags: row.tags || [],
    customFields: customFieldsArray,
    dateAdded: row.created_at?.toISOString() || null,
    dateUpdated: row.updated_at?.toISOString() || null,
  };
}

// Serializer DEDICATO per POST /contacts/search: produce lo shape ESATTO del
// contatto nella risposta reale di sorgente a questo endpoint (vedi
// .tmp-compare/source-real-francesco.json). NON tocca serializeContact (usato da
// GET /contacts e GET /contacts/:id, che hanno un altro shape). Campi letti dal
// raw sorgente persistito dal sync (db/130) quando presente, con fallback sensati;
// null dove sorgente usa null (non stringa vuota); opportunities/followers/
// attributionSource/additionalEmails/... dal raw (già nel payload di
// /contacts/search, nessuna chiamata extra). customFields con il source_id reale.
export async function serializeContactSearch(row, customValues = {}, customFieldDefs = []) {
  if (!row) return null;
  const generatedExtId = await getExternalId("contacts", row.id);
  const id = publicId(row) || generatedExtId;
  const raw = parseRaw(row.source_contact_raw);
  const cv = customValues || {};

  const firstName = pick(raw, "firstName", cv.firstName ?? "");
  const lastName = pick(raw, "lastName", cv.lastName ?? "");
  const dateAdded = row.created_at?.toISOString() ?? pick(raw, "dateAdded", null);
  const dateUpdated = row.updated_at?.toISOString() ?? pick(raw, "dateUpdated", null);
  const searchAfter = Array.isArray(raw.searchAfter)
    ? raw.searchAfter
    : [row.created_at ? new Date(row.created_at).getTime() : null, id];

  return {
    id,
    phoneLabel: pick(raw, "phoneLabel", null),
    country: pick(raw, "country", null),
    address: pick(raw, "address", null),
    source: pick(raw, "source", null),
    type: pick(raw, "type", null),
    locationId: row.location_external_id ?? pick(raw, "locationId", null),
    website: pick(raw, "website", nn(cv.website)),
    dnd: pick(raw, "dnd", false),
    state: pick(raw, "state", null),
    businessName: pick(raw, "businessName", null),
    customFields: buildCustomFields(cv, customFieldDefs),
    tags: Array.isArray(raw.tags) ? raw.tags : (row.tags || []),
    dateAdded,
    additionalEmails: pick(raw, "additionalEmails", []),
    phone: pick(raw, "phone", nn(cv.phone)),
    companyName: pick(raw, "companyName", nn(cv.companyName)),
    additionalPhones: pick(raw, "additionalPhones", []),
    dateUpdated,
    city: pick(raw, "city", null),
    dateOfBirth: pick(raw, "dateOfBirth", null),
    firstNameLowerCase: pick(raw, "firstNameLowerCase", (firstName || "").toLowerCase()),
    lastNameLowerCase: pick(raw, "lastNameLowerCase", (lastName || "").toLowerCase()),
    firstName,
    lastName,
    contactName: pick(raw, "contactName", `${firstName} ${lastName}`.trim().toLowerCase()),
    email: row.email ?? pick(raw, "email", null),
    assignedTo: pick(raw, "assignedTo", null),
    followers: pick(raw, "followers", []),
    validEmail: pick(raw, "validEmail", null),
    dndSettings: pick(raw, "dndSettings", {}),
    opportunities: pick(raw, "opportunities", []),
    postalCode: pick(raw, "postalCode", null),
    businessId: pick(raw, "businessId", null),
    searchAfter,
    timezone: pick(raw, "timezone", nn(cv.timezone)),
    inboundDndSettings: pick(raw, "inboundDndSettings", {}),
    attributionSource: pick(raw, "attributionSource", null),
    lastAttributionSource: pick(raw, "lastAttributionSource", null),
  };
}

export async function getContactCustomFields(siteId) {
  const rows = (await query(
    "SELECT id, field_key, external_id, source_id FROM custom_fields WHERE site_id = $1 AND object_key = 'contact' AND active = true",
    [siteId]
  )).rows;
  return rows;
}

export async function createContact(siteId, data = {}) {
  const email = normalizeEmail(data.email);
  if (!EMAIL_RE.test(email)) {
    const err = new Error("Email non valida");
    err.status = 400;
    throw err;
  }

  const exists = (await query("SELECT id FROM contacts WHERE site_id = $1 AND email = $2", [siteId, email])).rows[0];
  if (exists) {
    const err = new Error("Contatto già esistente");
    err.status = 409;
    throw err;
  }

  // Leggi location_external_id dal site.
  const siteRow = (await query("SELECT location_external_id, external_id FROM sites WHERE id = $1", [siteId])).rows[0];

  const tags = Array.isArray(data.tags) ? data.tags : [];
  const row = (await query(
    `INSERT INTO contacts (site_id, email, tags, created_at, updated_at)
     VALUES ($1, $2, $3, NOW(), NOW()) RETURNING *`,
    [siteId, email, tags]
  )).rows[0];

  // Salva custom values (address, city, state, ecc. + custom field).
  const customValues = {
    firstName: data.firstName ?? "",
    lastName: data.lastName ?? "",
    phone: data.phone ?? "",
    companyName: data.companyName ?? "",
    website: data.website ?? "",
    address1: data.address1 ?? "",
    city: data.city ?? "",
    state: data.state ?? "",
    postalCode: data.postalCode ?? "",
    country: data.country ?? "",
    timezone: data.timezone ?? "",
  };

  // Merge custom field utente se presenti.
  // I campi possono arrivare in due formati:
  // 1) Formato sorgente reale: { id: "<source_id>", value: "..." } — qui id è il source_id vero
  // 2) Formato interno legacy: { key: "<field_key>", field_value: "..." }
  // Risolviamo sempre tramite resolveCustomFieldKey che accetta sia source_id che external_id che field_key.
  if (Array.isArray(data.customFields)) {
    for (const cf of data.customFields) {
      let fieldKey;
      if (cf.id) {
        // Formato sorgente/esterno: usa id (può essere source_id o external_id/UUID interno)
        fieldKey = await resolveCustomFieldKey(siteId, cf.id);
      }
      if (!fieldKey && cf.key) {
        // Fallback retrocompatibilità: usa key
        fieldKey = await resolveCustomFieldKey(siteId, cf.key);
      }
      if (fieldKey) {
        customValues[fieldKey] = cf.value ?? cf.field_value ?? "";
      } else {
        console.warn(`customField: impossibile risolvere key/id "${cf.id || cf.key}" — entry ignorata`);
      }
    }
  }

  await setCustomValues(siteId, row.id, "contact", customValues);

  // locationId canonico clone: location_external_id ?? sites.external_id
  row.location_external_id = siteRow?.location_external_id || siteRow?.external_id || null;
  const fieldDefs = await getContactCustomFields(siteId);

  // Evento CRM (workflow/scoring/webhook OUT): stesso emettitore del flusso legacy
  emitContactEvent(siteId, row.email, "contact_created", { source: "api" }).catch(() => {});

  return serializeContact(row, customValues, fieldDefs);
}

const CONTACT_PARITY_ENDPOINT = "GET /contacts/:id";

// Confronto specifico per il singolo contatto (shadow-verifica, vedi
// services/ghl-parity.js): solo email (case-insensitive) e set di tag, non
// deep-equal completo — campi come customFields/profilo derivano da fonti
// locali (custom values) con una forma diversa da quella grezza di GHL, un
// confronto byte-per-byte darebbe sempre falso mismatch anche a dato corretto.
function compareContactSingle(clonePayload, ghlPayload) {
  const ghl = ghlPayload?.contact || ghlPayload;
  if (!ghl) return { equivalent: false, skipReason: null };
  const emailMatch = String(clonePayload.email || "").toLowerCase() === String(ghl.email || "").toLowerCase();
  const cloneTags = new Set((clonePayload.tags || []).map((t) => String(t).toLowerCase()));
  const ghlTags = new Set((ghl.tags || []).map((t) => String(t).toLowerCase()));
  const tagsMatch = cloneTags.size === ghlTags.size && [...cloneTags].every((t) => ghlTags.has(t));
  return { equivalent: emailMatch && tagsMatch, skipReason: null };
}

function scheduleContactParityCheck(siteId, contact, serializedContact) {
  if (!contact.source_id) return; // contatto locale, non collegato a GHL: niente da confrontare
  isPassthroughActive(siteId, CONTACT_PARITY_ENDPOINT)
    .then((active) => {
      if (active) return;
      return recordComparison({
        siteId,
        endpoint: CONTACT_PARITY_ENDPOINT,
        requestKey: contact.source_id,
        clonePayload: serializedContact,
        isEquivalent: compareContactSingle,
        fetchReal: async () => {
          const { loadConfig, createSourceClient } = await import("./source-sync/client.js");
          const cfg = await loadConfig(siteId);
          if (!cfg || !cfg.enabled) throw new Error("source-sync non configurato");
          const client = createSourceClient(cfg);
          return client.get(`/contacts/${contact.source_id}`);
        },
      });
    })
    .catch((err) => logger.error(`scheduleContactParityCheck fallita per contatto ${contact.id}: ${err.message}`));
}

export async function getContact(siteId, contactExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  // Leggi location_external_id dal site.
  const siteRow = (await query("SELECT location_external_id, external_id FROM sites WHERE id = $1", [siteId])).rows[0];
  contact.location_external_id = siteRow?.location_external_id || siteRow?.external_id || null;

  const customValues = await getCustomValues(siteId, contact.id, "contact");
  const fieldDefs = await getContactCustomFields(siteId);
  const serialized = await serializeContact(contact, customValues, fieldDefs);
  scheduleContactParityCheck(siteId, contact, serialized);
  return serialized;
}

export async function updateContact(siteId, contactExternalId, data = {}) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const updates = {};
  const currentTags = Array.isArray(contact.tags) ? contact.tags : [];
  if (Array.isArray(data.tags)) {
    updates.tags = data.tags;
  }

  if (Object.keys(updates).length > 0) {
    updates.updated_at = new Date();
    const setClauses = [];
    const values = [];
    let paramIdx = 1;
    for (const [k, v] of Object.entries(updates)) {
      setClauses.push(`${k} = $${paramIdx}`);
      values.push(v);
      paramIdx++;
    }
    values.push(contact.id);
    await query(
      `UPDATE contacts SET ${setClauses.join(", ")} WHERE id = $${paramIdx}`,
      values
    );
  }

  // Merge custom values.
  const currentCustom = await getCustomValues(siteId, contact.id, "contact");
  const mergeData = {};
  if (data.firstName !== undefined) mergeData.firstName = data.firstName;
  if (data.lastName !== undefined) mergeData.lastName = data.lastName;
  if (data.phone !== undefined) mergeData.phone = data.phone;
  if (data.companyName !== undefined) mergeData.companyName = data.companyName;
  if (data.website !== undefined) mergeData.website = data.website;
  if (data.address1 !== undefined) mergeData.address1 = data.address1;
  if (data.city !== undefined) mergeData.city = data.city;
  if (data.state !== undefined) mergeData.state = data.state;
  if (data.postalCode !== undefined) mergeData.postalCode = data.postalCode;
  if (data.country !== undefined) mergeData.country = data.country;
  if (data.timezone !== undefined) mergeData.timezone = data.timezone;

  if (Array.isArray(data.customFields)) {
    for (const cf of data.customFields) {
      let fieldKey;
      if (cf.id) {
        // Formato sorgente/esterno: usa id (può essere source_id o external_id/UUID interno)
        fieldKey = await resolveCustomFieldKey(siteId, cf.id);
      }
      if (!fieldKey && cf.key) {
        // Fallback retrocompatibilità: usa key
        fieldKey = await resolveCustomFieldKey(siteId, cf.key);
      }
      if (fieldKey) {
        mergeData[fieldKey] = cf.value ?? cf.field_value ?? "";
      } else {
        console.warn(`customField: impossibile risolvere key/id "${cf.id || cf.key}" — entry ignorata`);
      }
    }
  }

  const newCustom = { ...currentCustom, ...mergeData };
  if (Object.keys(mergeData).length > 0) {
    await setCustomValues(siteId, contact.id, "contact", newCustom);
  }

  const refreshed = (await query("SELECT * FROM contacts WHERE id = $1", [contact.id])).rows[0];
  const siteRow = (await query("SELECT location_external_id, external_id FROM sites WHERE id = $1", [siteId])).rows[0];
  refreshed.location_external_id = siteRow?.location_external_id || siteRow?.external_id || null;

  const fieldDefs = await getContactCustomFields(siteId);

  // Eventi CRM: contact_updated + tag_added per ogni nuovo tag
  emitContactEvent(siteId, refreshed.email, "contact_updated", { source: "api" }).catch(() => {});
  const before = Array.isArray(currentTags) ? currentTags : [];
  const after = Array.isArray(refreshed.tags) ? refreshed.tags : [];
  for (const t of after) {
    if (!before.includes(t)) {
      emitContactEvent(siteId, refreshed.email, "tag_added", { tag: t }).catch(() => {});
    }
  }

  return serializeContact(refreshed, newCustom, fieldDefs);
}

export async function deleteContact(siteId, contactExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  await query("DELETE FROM contacts WHERE id = $1", [contact.id]);
  return true;
}

export async function listContacts(siteId, filters = {}, serialize = serializeContact) {
  const { limit = 20, startAfterId = null, query: searchQuery = null, tag = null, email = null, sort = null, page = null } = filters;
  // filters array da POST /contacts/search [{ field, operator, value }].
  const filterArray = Array.isArray(filters.filters) ? filters.filters : null;

  let whereClause = "c.site_id = $1";
  const params = [siteId];
  let paramIdx = 2;

  // Filtri array applicati PRIMA di query/tag/email: un'unica sequenza di
  // placeholder $N coerente con params, nessun riordino dell'array dopo.
  const { whereSql: filterWhereSql, joinSql: filterJoinSql, params: filterParams, nextIdx } = buildFilterWhere(filterArray, paramIdx);
  if (filterWhereSql) {
    whereClause += ` AND ${filterWhereSql}`;
    params.push(...filterParams);
    paramIdx = nextIdx;
  }

  if (searchQuery) {
    whereClause += ` AND (c.email ILIKE $${paramIdx} OR c.external_id::text ILIKE $${paramIdx})`;
    params.push(`%${searchQuery}%`);
    paramIdx++;
  }
  if (tag) {
    whereClause += ` AND $${paramIdx} = ANY(c.tags)`;
    params.push(tag);
    paramIdx++;
  }
  if (email) {
    whereClause += ` AND c.email = $${paramIdx}`;
    params.push(normalizeEmail(email));
    paramIdx++;
  }

  // Conta totale (senza filtro di paginazione).
  const countRes = (await query(
    `SELECT COUNT(*) as total FROM contacts c${filterJoinSql ? " " + filterJoinSql : ""} WHERE ${whereClause}`,
    params
  )).rows[0];
  const total = parseInt(countRes.total, 10);

  // Aggiungi filtro di paginazione se presente.
  let paginationWhereClause = whereClause;
  const paginationParams = [...params];
  let paginationParamIdx = paramIdx;

  const usePageOffset = Number.isInteger(page) && page >= 1;

  if (!usePageOffset && startAfterId) {
    const afterContact = await findByAnyId("contacts", siteId, startAfterId);
    if (afterContact && afterContact.site_id === siteId) {
      paginationWhereClause += ` AND c.id < $${paginationParamIdx}`;
      paginationParams.push(afterContact.id);
      paginationParamIdx++;
    }
  }

  paginationParams.push(limit + 1);
  const limitParamIdx = paginationParamIdx;
  paginationParamIdx++;

  let offsetSql = "";
  if (usePageOffset) {
    const offset = (page - 1) * limit;
    paginationParams.push(offset);
    offsetSql = ` OFFSET $${paginationParamIdx}`;
    paginationParamIdx++;
  }

  const orderBy = buildOrderBy(sort);
  const querySql = `
    SELECT c.*, s.location_external_id
    FROM contacts c${filterJoinSql ? " " + filterJoinSql : ""}
    LEFT JOIN sites s ON c.site_id = s.id
    WHERE ${paginationWhereClause}
    ORDER BY ${orderBy} LIMIT $${limitParamIdx}${offsetSql}
  `;

   const rows = (await query(querySql, paginationParams)).rows;

  const contacts = [];
  for (let i = 0; i < Math.min(rows.length, limit); i++) {
    const row = rows[i];
    const customValues = await getCustomValues(siteId, row.id, "contact");
    const fieldDefs = await getContactCustomFields(siteId);
    const serialized = await serialize(row, customValues, fieldDefs);
    contacts.push(serialized);
  }

  // nextStartAfterId ha senso solo in modalità cursore (GET /contacts):
  // in modalità page (OFFSET) la pagina successiva è page+1, non un cursore.
  let nextStartAfterId = null;
  if (!usePageOffset && rows.length > limit) {
    const cursorRow = rows[limit];
    const generatedNextId = await getExternalId("contacts", cursorRow.id);
    nextStartAfterId = publicId(cursorRow) || generatedNextId;
  }

  return { contacts, total, nextStartAfterId };
}

export async function searchContacts(siteId, filters = {}) {
  // Serializer DEDICATO: /contacts/search deve essere byte-identico a sorgente
  // (shape diverso da serializeContact usato da GET /contacts e GET /contacts/:id).
  return listContacts(siteId, filters, serializeContactSearch);
}

export async function upsertContact(siteId, data = {}) {
  const email = normalizeEmail(data.email);
  if (!EMAIL_RE.test(email)) {
    const err = new Error("Email non valida");
    err.status = 400;
    throw err;
  }

  const existing = (await query("SELECT id, source_id, external_id FROM contacts WHERE site_id = $1 AND email = $2", [siteId, email])).rows[0];

  if (existing) {
    // UPDATE
    const updateId = publicId(existing) || (await getExternalId("contacts", existing.id));
    return { contact: await updateContact(siteId, updateId, data), created: false };
  } else {
    // CREATE
    return { contact: await createContact(siteId, data), created: true };
  }
}

export async function findDuplicates(siteId) {
  const rows = (await query(
    `SELECT email, COUNT(*) as cnt FROM contacts
     WHERE site_id = $1 GROUP BY email HAVING COUNT(*) > 1`,
    [siteId]
  )).rows;

  const results = [];
  for (const row of rows) {
    const contacts = (await query(
      "SELECT * FROM contacts WHERE site_id = $1 AND email = $2",
      [siteId, row.email]
    )).rows;
    for (const contact of contacts) {
      const customValues = await getCustomValues(siteId, contact.id, "contact");
      const fieldDefs = await getContactCustomFields(siteId);
      const siteRow = (await query("SELECT location_external_id, external_id FROM sites WHERE id = $1", [siteId])).rows[0];
      contact.location_external_id = siteRow?.location_external_id || siteRow?.external_id || null;
      results.push(await serializeContact(contact, customValues, fieldDefs));
    }
  }

  return results;
}

// ── Note subresource ──────────────────────────────────────────────────────

// GHL reale restituisce anche bodyText (testo semplice) oltre a body: la
// nostra colonna `body` non distingue HTML da testo semplice, quindi
// bodyText è ricavato togliendo eventuali tag — senza questo, un consumatore
// che si aspetta testo pulito (es. scheda operatore) mostra i tag grezzi.
// Verificato dal vivo su GHL reale (SINTOMO-NOTE-CLONE.md).
function stripHtml(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

export async function serializeNote(row) {
  if (!row) return null;
  const generatedId = await getExternalId("contact_notes", row.id);
  const id = publicId(row) || generatedId;
  let userId = null;
  if (row.user_id) {
    const userRow = (await query("SELECT source_id, external_id FROM users WHERE id = $1", [row.user_id])).rows[0];
    userId = publicId(userRow) || (await getExternalId("users", row.user_id));
  }
  let contactId = null;
  if (row.contact_id) {
    const contactRow = (await query("SELECT source_id, external_id FROM contacts WHERE id = $1", [row.contact_id])).rows[0];
    contactId = publicId(contactRow) || (await getExternalId("contacts", row.contact_id));
  }
  return {
    id,
    body: row.body || "",
    bodyText: stripHtml(row.body),
    userId,
    contactId,
    dateAdded: row.created_at?.toISOString() || null,
    dateUpdated: row.updated_at?.toISOString() || null,
  };
}

// Throttle del sync on-demand: ripetere il tentativo ad ogni richiesta della
// scheda contatto (anche quando GHL è irraggiungibile o il budget è esaurito)
// vanificherebbe il senso del budget giornaliero — 20 minuti bastano perché
// l'operatore che ricarica la scheda subito dopo non generi una nuova
// chiamata, ma il dato resta comunque "fresco entro riserva".
const NOTES_ONDEMAND_THROTTLE_MS = 20 * 60 * 1000;

// Sync on-demand delle note di UN contatto da GHL (SINTOMO-NOTE-CLONE.md:
// un contatto può risultare sincronizzato e recente, ma con 0 note locali
// perché il fix delle note può essere arrivato dopo l'ultimo sync di quel
// contatto specifico — un gap che il sync periodico non ripara da solo).
// Chiamato SOLO quando
// la lettura locale è "sospetta" (0 note), non ad ogni richiesta.
// Fail-safe per costruzione: qualunque errore (rete, 429/budget esaurito,
// sito senza source-sync configurato) fa fallire silenziosamente il
// refresh — non deve MAI rompere la lettura della scheda, che al peggio
// resta quella (eventualmente vuota) già in locale.
async function refreshContactNotesOnDemand(siteId, contact) {
  if (!contact.source_id) return false; // contatto locale, non collegato a GHL
  if (
    contact.notes_synced_at &&
    Date.now() - new Date(contact.notes_synced_at).getTime() < NOTES_ONDEMAND_THROTTLE_MS
  ) {
    return false; // già tentato di recente, rispetta il throttle
  }

  try {
    const { loadConfig, createSourceClient } = await import("./source-sync/client.js");
    const cfg = await loadConfig(siteId);
    if (!cfg || !cfg.enabled) return false; // sito senza source-sync attivo

    const client = createSourceClient(cfg);
    // sendLocationId:false — stesso motivo verificato dal vivo già documentato
    // in mappers/contacts.js: GET /contacts/{id}/notes rifiuta locationId in
    // query (il contatto è già scoped dall'id nel path).
    const notesRes = await client.get(`/contacts/${contact.source_id}/notes`, {}, { sendLocationId: false });
    const notes = notesRes?.notes || notesRes || [];

    const { upsertByExternalId } = await import("./source-sync/upsert.js");
    for (const n of notes) {
      await upsertByExternalId({
        table: "contact_notes",
        siteId,
        externalId: n.id,
        cols: {
          contact_email: contact.email,
          contact_id: contact.id,
          author_type: n.authorType || "human",
          author_name: n.authorName || "",
          body: n.body || "",
        },
        timestamps: { createdAt: n.dateAdded || new Date(), updatedAt: new Date() },
      });
    }
    await query("UPDATE contacts SET notes_synced_at = NOW() WHERE id = $1", [contact.id]);
    await recordSync({ siteId, sourceId: contact.source_id, resource: "notes", origin: "on-demand", count: notes.length });
    return notes.length > 0;
  } catch (err) {
    logger.error(`getContactNotes: sync on-demand fallito per contatto ${contact.id}: ${err.message}`);
    // Aggiorna comunque il timestamp per rispettare il throttle anche sugli
    // errori — altrimenti un sorgente irraggiungibile o senza budget farebbe
    // ritentare la chiamata ad OGNI richiesta della scheda, vanificando il
    // throttle e continuando a consumare budget/tempo di risposta per niente.
    await query("UPDATE contacts SET notes_synced_at = NOW() WHERE id = $1", [contact.id]).catch(() => {});
    await recordSync({ siteId, sourceId: contact.source_id, resource: "notes", origin: "on-demand", error: err.message });
    return false;
  }
}

const NOTES_PARITY_ENDPOINT = "GET /contacts/:id/notes";

// Confronto specifico per la shape delle note (shadow-verifica, vedi
// services/ghl-parity.js): id + body devono coincidere per tutte le note
// (stesso conteggio, stesso contenuto). Non pretendiamo l'uguaglianza
// byte-per-byte su OGNI metadato GHL (es. userId può non essere ancora
// risolto localmente): solo sul contenuto sostanziale che serviamo.
function compareNotesLists(clonePayload, ghlPayload) {
  const ghlNotes = ghlPayload?.notes || ghlPayload || [];
  if (clonePayload.length === 0 && ghlNotes.length === 0) {
    return { equivalent: false, skipReason: "both_empty" };
  }
  if (clonePayload.length !== ghlNotes.length) {
    return { equivalent: false, skipReason: null };
  }
  const key = (n) => String(n.id || "");
  const sortedClone = [...clonePayload].sort((a, b) => key(a).localeCompare(key(b)));
  const sortedGhl = [...ghlNotes].sort((a, b) => key(a).localeCompare(key(b)));
  for (let i = 0; i < sortedClone.length; i++) {
    if (key(sortedClone[i]) !== key(sortedGhl[i])) return { equivalent: false, skipReason: null };
    if ((sortedClone[i].body || "") !== (sortedGhl[i].body || "")) return { equivalent: false, skipReason: null };
  }
  return { equivalent: true, skipReason: null };
}

// Shadow-verifica fire-and-forget: MAI await-ata dal chiamante, non deve
// MAI rallentare la risposta della scheda contatto. Si ferma da sola una
// volta raggiunto il passthrough (100 confronti consecutivi identici per
// questo sito+endpoint, vedi ghl-parity.js).
function scheduleNotesParityCheck(siteId, contact, serializedNotes) {
  if (!contact.source_id) return; // contatto locale, non collegato a GHL: niente da confrontare
  isPassthroughActive(siteId, NOTES_PARITY_ENDPOINT)
    .then((active) => {
      if (active) return;
      return recordComparison({
        siteId,
        endpoint: NOTES_PARITY_ENDPOINT,
        requestKey: contact.source_id,
        clonePayload: serializedNotes,
        isEquivalent: compareNotesLists,
        fetchReal: async () => {
          const { loadConfig, createSourceClient } = await import("./source-sync/client.js");
          const cfg = await loadConfig(siteId);
          if (!cfg || !cfg.enabled) throw new Error("source-sync non configurato");
          const client = createSourceClient(cfg);
          return client.get(`/contacts/${contact.source_id}/notes`, {}, { sendLocationId: false });
        },
      });
    })
    .catch((err) => logger.error(`scheduleNotesParityCheck fallita per contatto ${contact.id}: ${err.message}`));
}

export async function getContactNotes(siteId, contactExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  let rows = (await query(
    "SELECT * FROM contact_notes WHERE site_id = $1 AND contact_id = $2 ORDER BY created_at DESC",
    [siteId, contact.id]
  )).rows;

  if (rows.length === 0) {
    const refreshed = await refreshContactNotesOnDemand(siteId, contact);
    if (refreshed) {
      rows = (await query(
        "SELECT * FROM contact_notes WHERE site_id = $1 AND contact_id = $2 ORDER BY created_at DESC",
        [siteId, contact.id]
      )).rows;
    }
  }

  const serialized = await Promise.all(rows.map(r => serializeNote(r)));
  scheduleNotesParityCheck(siteId, contact, serialized);
  return serialized;
}

export async function createContactNote(siteId, contactExternalId, data = {}) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const body = String(data.body || "").trim();
  if (!body) {
    const err = new Error("Body obbligatorio");
    err.status = 400;
    throw err;
  }

  let userId = null;
  if (data.userId) {
    const user = (await query(
      "SELECT id FROM users WHERE site_id = $1 AND external_id = $2",
      [siteId, data.userId]
    )).rows[0];
    if (!user) {
      const err = new Error("Utente non trovato");
      err.status = 400;
      throw err;
    }
    userId = user.id;
  }

  const row = (await query(
    "INSERT INTO contact_notes (site_id, contact_email, contact_id, user_id, body, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, NOW(), NULL) RETURNING *",
    [siteId, contact.email, contact.id, userId, body]
  )).rows[0];

  return serializeNote(row);
}

/** Nota singola del contatto (GHL: GET /contacts/{contactId}/notes/{id}). */
export async function getContactNote(siteId, contactExternalId, noteExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const note = await findByAnyId("contact_notes", siteId, noteExternalId);
  if (!note || note.contact_id !== contact.id) {
    const err = new Error("Nota non trovata");
    err.status = 404;
    throw err;
  }

  return serializeNote(note);
}

export async function updateContactNote(siteId, contactExternalId, noteExternalId, data = {}) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const note = await findByAnyId("contact_notes", siteId, noteExternalId);
  if (!note || note.contact_id !== contact.id) {
    const err = new Error("Nota non trovata");
    err.status = 404;
    throw err;
  }

  const body = String(data.body || "").trim();
  if (!body) {
    const err = new Error("Body obbligatorio");
    err.status = 400;
    throw err;
  }

  const updated = (await query(
    "UPDATE contact_notes SET body = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
    [body, note.id]
  )).rows[0];

  return serializeNote(updated);
}

export async function deleteContactNote(siteId, contactExternalId, noteExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const note = await findByAnyId("contact_notes", siteId, noteExternalId);
  if (!note || note.contact_id !== contact.id) {
    const err = new Error("Nota non trovata");
    err.status = 404;
    throw err;
  }

  const result = await query(
    "DELETE FROM contact_notes WHERE id = $1",
    [note.id]
  );
  return result.rowCount > 0;
}

// ── Task subresource ──────────────────────────────────────────────────────

export async function serializeTask(row) {
  if (!row) return null;
  const generatedId = await getExternalId("tasks", row.id);
  const id = publicId(row) || generatedId;
  let contactId = null;
  if (row.contact_id) {
    const contactRow = (await query("SELECT source_id, external_id FROM contacts WHERE id = $1", [row.contact_id])).rows[0];
    contactId = publicId(contactRow) || (await getExternalId("contacts", row.contact_id));
  }
  return {
    id,
    contactId,
    title: row.title || "",
    body: row.notes || "",
    dueDate: row.due_at ? new Date(row.due_at).toISOString() : null,
    completed: row.status === "done",
    reminderDate: row.reminder_date ? new Date(row.reminder_date).toISOString() : null,
    dateAdded: row.created_at?.toISOString() || null,
    dateUpdated: row.updated_at?.toISOString() || null,
  };
}

const TASKS_PARITY_ENDPOINT = "GET /contacts/:id/tasks";

// I task locali sono per EMAIL (non per contact_id), quindi possono includere
// task creati a mano dal CMS oltre a quelli sincronizzati da GHL: verifica
// che ogni task reale di GHL abbia un corrispettivo locale (sottoinsieme,
// vedi compareGhlSubset), non uguaglianza esatta come per le note.
function scheduleTasksParityCheck(siteId, contact, serializedTasks) {
  if (!contact.source_id) return;
  isPassthroughActive(siteId, TASKS_PARITY_ENDPOINT)
    .then((active) => {
      if (active) return;
      return recordComparison({
        siteId,
        endpoint: TASKS_PARITY_ENDPOINT,
        requestKey: contact.source_id,
        clonePayload: serializedTasks,
        isEquivalent: (clone, ghl) => compareGhlSubset(clone, ghl, { extractGhlList: (p) => p?.tasks || p || [] }),
        fetchReal: async () => {
          const { loadConfig, createSourceClient } = await import("./source-sync/client.js");
          const cfg = await loadConfig(siteId);
          if (!cfg || !cfg.enabled) throw new Error("source-sync non configurato");
          const client = createSourceClient(cfg);
          return client.get(`/contacts/${contact.source_id}/tasks`, {}, { sendLocationId: false });
        },
      });
    })
    .catch((err) => logger.error(`scheduleTasksParityCheck fallita per contatto ${contact.id}: ${err.message}`));
}

export async function getContactTasks(siteId, contactExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const rows = (await query(
    "SELECT * FROM tasks WHERE site_id = $1 AND email = $2 ORDER BY created_at DESC",
    [siteId, contact.email]
  )).rows;

  const serialized = await Promise.all(rows.map(r => serializeTask(r)));
  scheduleTasksParityCheck(siteId, contact, serialized);
  return serialized;
}

export async function createContactTask(siteId, contactExternalId, data = {}) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const title = String(data.title || "").trim();
  if (!title) {
    const err = new Error("Title obbligatorio");
    err.status = 400;
    throw err;
  }

  const notes = String(data.body || "").trim();
  const dueAt = data.dueDate ? new Date(data.dueDate) : null;
  const reminderDate = data.reminderDate ? new Date(data.reminderDate) : null;

  const row = (await query(
    "INSERT INTO tasks (site_id, email, title, notes, due_at, reminder_date, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, 'open', NOW()) RETURNING *",
    [siteId, contact.email, title, notes, dueAt, reminderDate]
  )).rows[0];

  return serializeTask(row);
}

export async function updateContactTask(siteId, contactExternalId, taskExternalId, data = {}) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const task = await findByAnyId("tasks", siteId, taskExternalId);
  if (!task || task.email !== contact.email) {
    const err = new Error("Task non trovato");
    err.status = 404;
    throw err;
  }

  const updates = {};
  if (data.title !== undefined) {
    const title = String(data.title || "").trim();
    if (!title) {
      const err = new Error("Title obbligatorio");
      err.status = 400;
      throw err;
    }
    updates.title = title;
  }
  if (data.body !== undefined) updates.notes = String(data.body || "").trim();
  if (data.dueDate !== undefined) updates.due_at = data.dueDate ? new Date(data.dueDate) : null;
  if (data.reminderDate !== undefined) updates.reminder_date = data.reminderDate ? new Date(data.reminderDate) : null;
  if (data.completed !== undefined) {
    updates.status = data.completed ? "done" : "open";
  }

  if (Object.keys(updates).length > 0) {
    const setClauses = [];
    const values = [];
    let paramIdx = 1;
    for (const [k, v] of Object.entries(updates)) {
      setClauses.push(`${k} = $${paramIdx}`);
      values.push(v);
      paramIdx++;
    }
    values.push(task.id);
    await query(
      `UPDATE tasks SET ${setClauses.join(", ")} WHERE id = $${paramIdx}`,
      values
    );
  }

  const updated = (await query("SELECT * FROM tasks WHERE id = $1", [task.id])).rows[0];
  return serializeTask(updated);
}

export async function deleteContactTask(siteId, contactExternalId, taskExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const task = await findByAnyId("tasks", siteId, taskExternalId);
  if (!task || task.email !== contact.email) {
    const err = new Error("Task non trovato");
    err.status = 404;
    throw err;
  }

  const result = await query(
    "DELETE FROM tasks WHERE id = $1",
    [task.id]
  );
  return result.rowCount > 0;
}

// ── Follower subresource ──────────────────────────────────────────────────

export async function serializeFollower(row) {
  if (!row) return null;
  return {
    id: row.external_id,
    firstName: row.name || "",
    email: row.email || "",
  };
}

export async function getContactFollowers(siteId, contactExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const rows = (await query(
    `SELECT u.external_id, u.source_id, u.name, u.email FROM contact_followers cf
     JOIN users u ON u.id = cf.user_id
     WHERE cf.contact_id = $1 ORDER BY cf.created_at DESC`,
    [contact.id]
  )).rows;

  return rows.map(r => ({ id: publicId(r) || r.external_id, firstName: r.name || "", email: r.email || "" }));
}

export async function addContactFollower(siteId, contactExternalId, userExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const user = await findByAnyId("users", siteId, userExternalId);
  if (!user) {
    const err = new Error("Utente non trovato");
    err.status = 400;
    throw err;
  }

  // BUG preesistente corretto: contact_followers.site_id è NOT NULL senza
  // default e il vincolo UNIQUE reale è (site_id, contact_id, user_id) —
  // l'INSERT precedente omettendo site_id falliva SEMPRE, mascherato dal
  // try/catch vuoto (l'endpoint follower non aggiungeva mai nulla).
  await query(
    "INSERT INTO contact_followers (site_id, contact_id, user_id) VALUES ($1, $2, $3) ON CONFLICT (site_id, contact_id, user_id) DO NOTHING",
    [siteId, contact.id, user.id]
  );

  return { id: publicId(user) || user.external_id, firstName: user.name || "", email: user.email || "" };
}

export async function removeContactFollower(siteId, contactExternalId, userExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const user = await findByAnyId("users", siteId, userExternalId);
  if (!user) {
    const err = new Error("Utente non trovato");
    err.status = 400;
    throw err;
  }

  const result = await query(
    "DELETE FROM contact_followers WHERE contact_id = $1 AND user_id = $2",
    [contact.id, user.id]
  );
  return result.rowCount > 0;
}

// ── Appointment subresource ───────────────────────────────────────────────

export async function getContactAppointments(siteId, contactExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const rows = (await query(
    `SELECT external_id, source_id, title, start_time, end_time, status
     FROM booking_appointments
     WHERE site_id = $1 AND contact_email = $2
     ORDER BY start_time DESC LIMIT 50`,
    [siteId, contact.email]
  )).rows;

  return rows.map(r => ({
    id: publicId(r) || r.external_id,
    title: r.title || "",
    startTime: r.start_time?.toISOString() || null,
    endTime: r.end_time?.toISOString() || null,
    status: r.status || "confirmed",
  }));
}

// ── Email verification ────────────────────────────────────────────────────

import { verifySubscriberEmail } from "./email-verify.js";

export async function getContactEmailVerification(siteId, contactExternalId) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const result = await verifySubscriberEmail(contact.email);
  return {
    email: contact.email,
    status: result.status,
    reason: result.reason,
  };
}

// ── Tags subresource (sorgente POST /contacts/{contactId}/tags) ──────────
// AGGIUNGE tag esistenti alla lista (non sovrascrive). Restituisce
// tutti i tag dopo l'aggiunta.

export async function addContactTags(siteId, contactExternalId, newTags) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const existing = Array.isArray(contact.tags) ? contact.tags : [];
  const merged = [...existing];
  for (const tag of newTags) {
    if (typeof tag !== "string" || !tag.trim()) continue;
    const t = tag.trim();
    if (!merged.includes(t)) merged.push(t);
  }

  await query(
    "UPDATE contacts SET tags = $1, updated_at = NOW() WHERE id = $2 AND site_id = $3",
    [merged, contact.id, siteId]
  );

  const refreshed = (await query(
    "SELECT tags FROM contacts WHERE id = $1 AND site_id = $2",
    [contact.id, siteId]
  )).rows[0];
  return { tags: refreshed?.tags || merged };
}

export async function removeContactTags(siteId, contactExternalId, tagsToRemove) {
  const contact = await findByAnyId("contacts", siteId, contactExternalId);
  if (!contact || contact.site_id !== siteId) {
    const err = new Error("Contatto non trovato");
    err.status = 404;
    throw err;
  }

  const existing = Array.isArray(contact.tags) ? contact.tags : [];
  const remaining = existing.filter((t) => !tagsToRemove.includes(t));

  await query(
    "UPDATE contacts SET tags = $1, updated_at = NOW() WHERE id = $2 AND site_id = $3",
    [remaining, contact.id, siteId]
  );

  const refreshed = (await query(
    "SELECT tags FROM contacts WHERE id = $1 AND site_id = $2",
    [contact.id, siteId]
  )).rows[0];
  return { tags: refreshed?.tags || remaining };
}
