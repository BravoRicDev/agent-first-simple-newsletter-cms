/*
 * Captcha proof-of-work del CMS, lato browser (server: src/services/form-captcha.js).
 *
 * Form del builder ({{form:slug}}): il tag viene inserito da solo.
 * Form scritto a mano, anche con fetch(): basta questo tag nella pagina
 *   <script src="/captcha/client.js" data-endpoint="/forms/SITO/SLUG" data-form="#id-del-form" defer></script>
 *
 * Intercetta il submit, risolve la challenge, mette la soluzione nel campo
 * nascosto "cms_captcha" e fa ripartire il submit: il codice della pagina
 * (invio normale o new FormData(form)) resta com'è. Se il form non ha il
 * captcha attivo il submit passa senza modifiche.
 *
 * Lo stesso file fa anche da Web Worker. SHA-256 è in JS puro perché
 * crypto.subtle non esiste sulle pagine http.
 */
(function () {
  "use strict";
  var FIELD = "cms_captcha";

  var K = [];
  (function () {
    function frac(x) { return ((x - Math.floor(x)) * 4294967296) | 0; }
    for (var n = 2; K.length < 64; n++) {
      var prime = true;
      for (var f = 2; f * f <= n; f++) if (n % f === 0) { prime = false; break; }
      if (prime) K.push(frac(Math.pow(n, 1 / 3)));
    }
  })();
  var W = new Int32Array(64);

  // Primi 32 bit di sha256(msg), msg ASCII sotto i 56 caratteri (un blocco).
  function sha256Head(msg) {
    var i, len = msg.length;
    for (i = 0; i < 16; i++) W[i] = 0;
    for (i = 0; i < len; i++) W[i >> 2] |= msg.charCodeAt(i) << (24 - (i & 3) * 8);
    W[len >> 2] |= 0x80 << (24 - (len & 3) * 8);
    W[15] = len * 8;
    var a = 0x6a09e667, b = 0xbb67ae85 | 0, c = 0x3c6ef372, d = 0xa54ff53a | 0;
    var e = 0x510e527f, f = 0x9b05688c | 0, g = 0x1f83d9ab, h = 0x5be0cd19;
    for (i = 0; i < 64; i++) {
      if (i > 15) {
        var x = W[i - 15], y = W[i - 2];
        W[i] = (W[i - 16] + W[i - 7]
          + ((x >>> 7 | x << 25) ^ (x >>> 18 | x << 14) ^ (x >>> 3))
          + ((y >>> 17 | y << 15) ^ (y >>> 19 | y << 13) ^ (y >>> 10))) | 0;
      }
      var t1 = (h + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7))
        + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
      var t2 = (((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10))
        + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    return (a + 0x6a09e667) >>> 0;
  }

  // step(ms): lavora al massimo ms millisecondi, ritorna la soluzione o null.
  function createSolver(job) {
    var nonce = job.challenge.split(".")[1];
    var found = [], n = 0;
    return function step(ms) {
      var end = Date.now() + ms;
      while (found.length < job.puzzles) {
        var prefix = nonce + "." + found.length + ".";
        for (var stop = n + 500; n < stop; n++) {
          if (sha256Head(prefix + n) >>> (32 - job.bits) === 0) { found.push(n); n = -1; break; }
        }
        if (n === -1) n = 0;
        if (found.length < job.puzzles && Date.now() >= end) return null;
      }
      return job.challenge + ":" + found.join(",");
    };
  }

  if (typeof document === "undefined") {
    self.onmessage = function (ev) { self.postMessage(createSolver(ev.data)(Infinity)); };
    return;
  }

  var script = document.currentScript;
  var api = window.cmsCaptcha || (window.cmsCaptcha = createApi(script ? script.src : "/captcha/client.js"));
  if (script && script.getAttribute("data-endpoint")) {
    api.protect(script.getAttribute("data-endpoint"), script.getAttribute("data-form"));
  }

  function createApi(src) {
    var rules = [];

    // Ripiego senza Worker (CSP, browser vecchi): a fettine, la pagina resta viva.
    function solveInSlices(job) {
      return new Promise(function (resolve) {
        var step = createSolver(job);
        (function next() {
          var token = step(12);
          if (token) resolve(token); else setTimeout(next, 0);
        })();
      });
    }

    function solve(job) {
      return new Promise(function (resolve) {
        var worker;
        function fallback() {
          if (worker) worker.terminate();
          resolve(solveInSlices(job));
        }
        try {
          worker = new Worker(src);
          worker.onmessage = function (ev) { worker.terminate(); resolve(ev.data); };
          worker.onerror = fallback;
          worker.postMessage(job);
        } catch (e) { fallback(); }
      });
    }

    // Promise di { value, until }: value vuoto = captcha non attivo sul form.
    function token(endpoint) {
      return fetch(endpoint + "/challenge", { headers: { Accept: "application/json" }, cache: "no-store" })
        .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
        .then(function (job) {
          if (!job.enabled) return { value: "", until: Infinity };
          var until = Date.now() + (job.expires_in - 30) * 1000;
          return solve(job).then(function (value) { return { value: value, until: until }; });
        });
    }

    function endpointFor(form) {
      if (!form || form.nodeName !== "FORM") return null;
      for (var i = 0; i < rules.length; i++) {
        if (rules[i].selector ? form.matches(rules[i].selector) : form.getAttribute("action") === rules[i].endpoint) return rules[i].endpoint;
      }
      return null;
    }

    // Una sola soluzione in preparazione per form; un errore di rete si può ritentare.
    function prepare(form, endpoint) {
      var state = form.__cmsCaptcha || (form.__cmsCaptcha = {});
      if (state.ready && state.ready.until <= Date.now()) state.ready = null;
      if (!state.ready && !state.pending) {
        state.pending = token(endpoint).then(
          function (t) { state.pending = null; state.ready = t; },
          function () { state.pending = null; }
        );
      }
      return state;
    }

    function setField(form, value) {
      var input = form.querySelector('input[name="' + FIELD + '"]');
      if (!value) { if (input) input.parentNode.removeChild(input); return; }
      if (!input) {
        input = document.createElement("input");
        input.type = "hidden";
        input.name = FIELD;
        form.appendChild(input);
      }
      input.value = value;
    }

    function resubmit(form, submitter) {
      if (form.requestSubmit) {
        if (submitter && submitter.form === form) form.requestSubmit(submitter); else form.requestSubmit();
        return;
      }
      var ev = document.createEvent("Event");
      ev.initEvent("submit", true, true);
      if (form.dispatchEvent(ev)) HTMLFormElement.prototype.submit.call(form);
    }

    // Si comincia appena il visitatore tocca il form: all'invio è già pronto.
    document.addEventListener("focusin", function (ev) {
      var form = ev.target && ev.target.form;
      var endpoint = endpointFor(form);
      if (endpoint) prepare(form, endpoint);
    });

    // In cattura su document: prima dei listener della pagina.
    document.addEventListener("submit", function (ev) {
      var form = ev.target;
      var endpoint = endpointFor(form);
      if (!endpoint) return;
      var state = prepare(form, endpoint);
      // failed: rete assente. Il submit passa lo stesso, così l'errore del
      // server arriva a chi compila invece di un pulsante che non fa nulla.
      if (state.ready || state.failed) {
        setField(form, state.ready ? state.ready.value : "");
        // Monouso: al prossimo invio serve una soluzione nuova.
        if (!state.ready || state.ready.value) state.ready = null;
        state.failed = false;
        return;
      }
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (state.waiting) return;
      state.waiting = true;
      form.setAttribute("aria-busy", "true");
      state.pending.then(function () {
        state.waiting = false;
        form.removeAttribute("aria-busy");
        if (!state.ready) state.failed = true;
        resubmit(form, ev.submitter);
      });
    }, true);

    return {
      // Per chi costruisce il corpo della richiesta senza FormData(form):
      // cmsCaptcha.token("/forms/SITO/SLUG").then(function (t) { body.cms_captcha = t; })
      token: function (endpoint) { return token(endpoint).then(function (t) { return t.value; }); },
      protect: function (endpoint, selector) { rules.push({ endpoint: endpoint, selector: selector || "" }); },
    };
  }
})();
