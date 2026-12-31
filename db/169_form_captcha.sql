-- Captcha proof-of-work opzionale, per singolo form (default: spento).
ALTER TABLE forms ADD COLUMN IF NOT EXISTS captcha BOOLEAN NOT NULL DEFAULT false;

-- Challenge già spese (monouso). Sta nel DB e non in memoria perché con più
-- nodi la stessa soluzione potrebbe essere ripresentata a un nodo diverso.
-- Le righe scadute vengono eliminate da services/form-captcha.js.
CREATE TABLE IF NOT EXISTS form_captcha_used (
  nonce      VARCHAR(32) PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_form_captcha_used_expires ON form_captcha_used (expires_at);
