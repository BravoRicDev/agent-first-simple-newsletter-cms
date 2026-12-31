import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";
import express from "express";
import { query } from "../src/db.js";
import { createTestSite, closeDb } from "./helpers.js";
import formsRouter from "../src/routes/forms.js";
import { expandPageContent } from "../src/services/page-renderer.js";
import { createChallenge, verifySolution } from "../src/services/form-captcha.js";

// Risolve con il codice VERO del browser (ramo Web Worker di client.js): se
// client e server divergono sull'algoritmo, questi test si rompono.
const clientCode = fs.readFileSync(new URL("../public/captcha/client.js", import.meta.url), "utf8");
function solve(job) {
  let result;
  const self = { postMessage: (v) => { result = v; } };
  vm.runInNewContext(clientCode, { self });
  self.onmessage({ data: job });
  return result;
}

describe("captcha per singolo form", () => {
  let site, server, baseUrl, n = 0;

  const fields = JSON.stringify([
    { key: "nome", label: "Nome", type: "text" },
    { key: "email", label: "Email", type: "email", required: true },
  ]);

  before(async () => {
    site = await createTestSite("Form Captcha Test");
    await query("INSERT INTO forms (site_id, slug, name, fields) VALUES ($1, 'libero', 'Libero', $2)", [site.id, fields]);
    await query("INSERT INTO forms (site_id, slug, name, fields, captcha) VALUES ($1, 'protetto', 'Protetto', $2, true)", [site.id, fields]);
    await query("INSERT INTO forms (site_id, slug, name, fields, captcha) VALUES ($1, 'altro', 'Altro', $2, true)", [site.id, fields]);

    const app = express();
    // Un IP diverso per richiesta: qui si prova il captcha, non il rate limit.
    app.set("trust proxy", 1);
    app.use(express.urlencoded({ extended: false }));
    app.use(express.json());
    app.use((req, res, next) => {
      res.locals.t = (k) => k;
      res.render = (view, opts) => res.send(`${view}:${opts.message}`);
      next();
    });
    app.use(formsRouter);
    await new Promise(resolve => {
      server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
    });
  });

  after(async () => { server.close(); await closeDb(); });

  async function send(slug, body, headers = { Accept: "application/json" }) {
    n++;
    const res = await fetch(`${baseUrl}/forms/${site.id}/${slug}`, {
      method: "POST", redirect: "manual",
      headers: { "X-Forwarded-For": `10.9.${n >> 8}.${n & 255}`, ...headers },
      body: new URLSearchParams(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* risposta HTML */ }
    return { status: res.status, json, text };
  }
  const challenge = async (slug) => (await fetch(`${baseUrl}/forms/${site.id}/${slug}/challenge`)).json();
  const count = async (slug) => (await query(
    "SELECT COUNT(*)::int AS c FROM form_submissions WHERE site_id = $1 AND form_slug = $2", [site.id, slug]
  )).rows[0].c;

  test("spento (default): invio e HTML invariati, challenge disattivata", async () => {
    const r = await send("libero", { email: "a@example.test" });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(await count("libero"), 1);
    assert.deepEqual(await challenge("libero"), { enabled: false });
    assert.deepEqual(await challenge("inesistente"), { enabled: false });

    const html = await expandPageContent(site.id, "{{form:libero}}");
    assert.doesNotMatch(html, /captcha|noscript/i);
  });

  test("acceso: il tag viene aggiunto e il form risulta identico per il resto", async () => {
    const on = await expandPageContent(site.id, "{{form:protetto}}");
    const off = await expandPageContent(site.id, "{{form:libero}}");
    const tag = `<script src="/captcha/client.js" data-endpoint="/forms/${site.id}/protetto" defer></script>`;
    assert.ok(on.includes(tag));
    const rest = on.replace(tag, "").replace(/\n<noscript>.*<\/noscript>\n/, "");
    assert.equal(rest.replaceAll("protetto", "libero"), off);
  });

  test("soluzione valida → accettata, non salvata tra i dati, una volta sola", async () => {
    const token = solve(await challenge("protetto"));
    const before = await count("protetto");
    const r = await send("protetto", { email: "b@example.test", cms_captcha: token });
    assert.equal(r.status, 200);
    assert.equal(await count("protetto"), before + 1);
    const data = (await query("SELECT data FROM form_submissions WHERE site_id = $1 AND form_slug = 'protetto'", [site.id])).rows[0].data;
    assert.deepEqual(data, { email: "b@example.test" });

    const replay = await send("protetto", { email: "c@example.test", cms_captcha: token });
    assert.equal(replay.status, 403);
    assert.equal(replay.json.code, "captcha_replayed");
    assert.equal(await count("protetto"), before + 1);
  });

  test("due invii simultanei con la stessa soluzione → ne passa uno solo", async () => {
    const token = solve(await challenge("altro"));
    const results = await Promise.all([1, 2, 3, 4].map(i => send("altro", { email: `r${i}@example.test`, cms_captcha: token })));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 403, 403, 403]);
    assert.equal(await count("altro"), 1);
  });

  test("mancante, falsificata, di un altro form o non risolta → 403 e nessun salvataggio", async () => {
    const before = await count("protetto");
    const good = await challenge("protetto");
    const [exp, nonce, sig] = good.challenge.split(".");
    const solved = solve(good);
    const cases = [
      [undefined, "captcha_required"],
      ["", "captcha_required"],
      ["spazzatura", "captcha_invalid"],
      [solved.replace(sig, crypto.randomBytes(32).toString("base64url")), "captcha_invalid"],
      [solved.replace(exp, String(Number(exp) + 9999)), "captcha_invalid"],
      [solved.replace(nonce, crypto.randomBytes(16).toString("base64url")), "captcha_invalid"],
      [`${good.challenge}:0,0,0,0,0,0,0,0`, "captcha_invalid"],
      [solved.slice(0, solved.lastIndexOf(",")), "captcha_invalid"],
      [solve(await challenge("altro")), "captcha_invalid"],
    ];
    for (const [token, code] of cases) {
      const r = await send("protetto", { email: "x@example.test", ...(token === undefined ? {} : { cms_captcha: token }) });
      assert.equal(r.status, 403, String(token));
      assert.equal(r.json.code, code, String(token));
    }
    assert.equal(await count("protetto"), before);
    // I tentativi falliti non bruciano la soluzione buona.
    assert.equal(await verifySolution(site.id, "protetto", solved), null);
  });

  test("scaduta → rifiutata", async () => {
    const token = solve(createChallenge(site.id, "protetto", { ttlSeconds: -1 }));
    const r = await send("protetto", { email: "s@example.test", cms_captcha: token });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "captcha_expired");
  });

  test("invio classico del browser senza soluzione → pagina di errore, non JSON", async () => {
    const r = await send("protetto", { email: "h@example.test" }, { Accept: "text/html" });
    assert.equal(r.status, 403);
    assert.equal(r.text, "error:api.forms.captchaFailed");
  });
});
