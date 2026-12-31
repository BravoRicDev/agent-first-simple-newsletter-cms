import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createTestSite, closeDb } from "./helpers.js";
import { startApp, httpReq, addDomain, makePage } from "./ext-helpers.js";
import { query } from "../src/db.js";
import { publicCatchAllRouter } from "../src/routes/serve.js";
import { build404Html } from "../src/services/static-export.js";
import { expandPageContent } from "../src/services/page-renderer.js";

const HTML = "<html><head></head><body><p>contenuto-home</p></body></html>";

describe("URL inesistenti: 404 invece del redirect alla home", () => {
  let site, app, domain;

  before(async () => {
    site = await createTestSite("Sito Quattro");
    domain = await addDomain(site.id);
    await makePage(site.id, { url_path: "/", content: HTML, extra: { layout_mode: "standalone" } });
    await makePage(site.id, { url_path: "/esiste", content: HTML, extra: { layout_mode: "standalone" } });
    await query("INSERT INTO redirects (site_id, from_path, to_path, code) VALUES ($1, '/vecchia', '/esiste', 301)", [site.id]);
    app = await startApp({ routers: [publicCatchAllRouter] });
  });

  after(async () => { app.close(); });

  test("pagina inesistente -> 404 HTML noindex, non la homepage", async () => {
    const r = await httpReq(app.baseUrl, "/non-esiste", { host: domain });
    assert.equal(r.status, 404);
    assert.match(r.headers["content-type"], /text\/html/);
    assert.equal(r.headers["cache-control"], "no-cache");
    assert.ok(r.text.includes("Pagina non trovata"));
    assert.ok(r.text.includes("Sito Quattro"));
    assert.ok(r.text.includes("noindex"));
    assert.ok(!r.text.includes("contenuto-home"));
  });

  test("file inesistenti (favicon.ico, immagini) -> 404 testuale", async () => {
    for (const p of ["/favicon.ico", "/img/manca.jpg"]) {
      const r = await httpReq(app.baseUrl, p, { host: domain });
      assert.equal(r.status, 404, p);
      assert.match(r.headers["content-type"], /text\/plain/);
    }
  });

  test("home, pagine esistenti e redirect della tabella restano invariati", async () => {
    assert.equal((await httpReq(app.baseUrl, "/", { host: domain })).status, 200);
    assert.equal((await httpReq(app.baseUrl, "/esiste", { host: domain })).status, 200);
    const r = await httpReq(app.baseUrl, "/vecchia", { host: domain });
    assert.equal(r.status, 301);
    assert.equal(r.headers.location, "/esiste");
  });

  test("404.html esportato = pagina 404 live", async () => {
    const live = await httpReq(app.baseUrl, "/non-esiste", { host: domain });
    assert.equal(await build404Html(site.id), live.text);
    assert.equal(await build404Html(-1), null);
  });
});

describe("script UTM dentro il documento", () => {
  after(async () => { await closeDb(); });

  test("inserito prima del </body> di chiusura, niente dopo </html>", async () => {
    const site = await createTestSite("UTM body");
    const out = await expandPageContent(site.id, `<html><body><script>var a = "</body>";</script><p>x</p></BODY>\n</html>\n`);
    assert.ok(out.includes(`<script>var a = "</body>";</script><p>x</p><script>`), "il </body> dentro la stringa JS non va toccato");
    assert.match(out, /<\/script>\n<\/BODY>\n<\/html>\n$/);
  });

  test("frammento senza </body>: script in coda", async () => {
    const site = await createTestSite("UTM fragment");
    const out = await expandPageContent(site.id, "<p>x</p>");
    assert.match(out, /^<p>x<\/p><script>[\s\S]*<\/script>$/);
  });
});

// Verifica statica (come route-order.test.js): Caddy e "trust proxy" devono
// restare allineati, altrimenti req.ip torna a essere l'IP del proxy.
describe("IP reale del visitatore dietro i due proxy", () => {
  const caddy = fs.readFileSync(new URL("../caddy-gestito/Caddyfile.gestito", import.meta.url), "utf8");
  const index = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");

  test("Caddy gestito inoltra un solo IP verificato e il CMS si fida di 1 hop", () => {
    assert.match(caddy, /trusted_proxies static \{\$EDGE_PROXY_CIDR:[\d.]+\/\d+\}/);
    assert.match(caddy, /trusted_proxies_strict/);
    assert.match(caddy, /header_up X-Forwarded-For \{client_ip\}/);
    assert.match(index, /app\.set\("trust proxy", 1\)/);
  });
});
