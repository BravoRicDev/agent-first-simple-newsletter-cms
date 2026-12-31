import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import express from "express";
import { query } from "../src/db.js";
import { createTestSite, closeDb } from "./helpers.js";
import newsletterRouter from "../src/routes/newsletter.js";
import { createChallenge } from "../src/services/form-captcha.js";

// Come in form-captcha.test.js: si risolve con il codice vero del browser.
const clientCode = fs.readFileSync(new URL("../public/captcha/client.js", import.meta.url), "utf8");
function solve(job) {
  let result;
  const self = { postMessage: (v) => { result = v; } };
  vm.runInNewContext(clientCode, { self });
  self.onmessage({ data: job });
  return result;
}

describe("captcha dei form e POST /newsletter/:siteId/subscribe", () => {
  let site, server, baseUrl;
  // no-reply@: superato il captcha l'iscrizione è bloccata (400) dalla verifica
  // email, quindi il test non dipende da DNS né da un server SMTP.
  const email = "no-reply@example.test";

  before(async () => {
    site = await createTestSite("Newsletter Captcha Test");
    await query(
      `INSERT INTO newsletter_settings (site_id, smtp_host, smtp_port, smtp_user, smtp_pass, from_email)
       VALUES ($1, '127.0.0.1', 1, 'u', 'p', 'n@example.test')`, [site.id]);
    await query(
      "INSERT INTO forms (site_id, slug, name, fields, newsletter_optin_key) VALUES ($1, 'iscriviti', 'Iscriviti', '[]', 'consenso')", [site.id]);
    await query("INSERT INTO forms (site_id, slug, name, fields, captcha) VALUES ($1, 'contatti', 'Contatti', '[]', true)", [site.id]);

    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(express.json());
    app.use((req, res, next) => { res.locals.t = (k) => k; next(); });
    app.use(newsletterRouter);
    await new Promise(resolve => {
      server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
    });
  });

  after(async () => { server.close(); await closeDb(); });

  const setCaptcha = (on) => query("UPDATE forms SET captcha = $2 WHERE site_id = $1 AND slug = 'iscriviti'", [site.id, on]);
  const challenge = async () => (await fetch(`${baseUrl}/newsletter/${site.id}/subscribe/challenge`)).json();
  async function subscribe(body) {
    const res = await fetch(`${baseUrl}/newsletter/${site.id}/subscribe`, {
      method: "POST", redirect: "manual", body: new URLSearchParams({ email, ...body }),
    });
    return { status: res.status, json: await res.json() };
  }

  test("nessun form con captcha che iscrive: la rotta resta com'era", async () => {
    assert.deepEqual(await challenge(), { enabled: false });
    const r = await subscribe({});
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "api.common.invalidEmail");
  });

  test("form con captcha che iscrive: senza soluzione valida → 403, nessun iscritto", async () => {
    await setCaptcha(true);
    const cases = [
      [{}, "captcha_required"],
      [{ cms_captcha: "spazzatura" }, "captcha_invalid"],
      [{ cms_captcha: solve(createChallenge(site.id, "iscriviti")) }, "captcha_invalid"],
    ];
    for (const [body, code] of cases) {
      const r = await subscribe({ ...body, email: "persona@example.test" });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, code);
    }
    const c = (await query("SELECT COUNT(*)::int AS c FROM newsletter_subscribers WHERE site_id = $1", [site.id])).rows[0].c;
    assert.equal(c, 0);
  });

  test("soluzione valida → supera il captcha, una volta sola", async () => {
    await setCaptcha(true);
    const token = solve(await challenge());
    const r = await subscribe({ cms_captcha: token });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "api.common.invalidEmail");
    const replay = await subscribe({ cms_captcha: token });
    assert.equal(replay.status, 403);
    assert.equal(replay.json.code, "captcha_replayed");
  });
});
