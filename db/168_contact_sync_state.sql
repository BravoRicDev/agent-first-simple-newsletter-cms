-- Ultimo sync riuscito per (contatto, risorsa figlia), es. resource='notes'.
-- synced_at avanza solo su GET sorgente riuscito (anche con 0 elementi);
-- su errore resta il valore precedente e si valorizza error/error_at.
-- source: 'hunt' (sync periodico), 'forced' (endpoint per-contatto),
-- 'on-demand' (scheda contatto), 'clone-sibling' (slave dal master).
CREATE TABLE IF NOT EXISTS contact_sync_state (
  site_id    INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  resource   VARCHAR(40) NOT NULL,
  synced_at  TIMESTAMPTZ NULL,
  source     VARCHAR(20) NULL,
  item_count INTEGER NULL,
  error      TEXT NULL,
  error_at   TIMESTAMPTZ NULL,
  PRIMARY KEY (contact_id, resource)
);
CREATE INDEX IF NOT EXISTS idx_contact_sync_state_site_resource
  ON contact_sync_state (site_id, resource, synced_at);
