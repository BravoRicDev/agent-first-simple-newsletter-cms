import { test, describe } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { stripJsComments, collapseBlankLines, stripAllComments } from "../src/services/comment-strip.js";

describe("comment-strip: template literal", () => {
  test("le interpolazioni non vengono duplicate", () => {
    const js = "const a = `${d}d ${h}h`;";
    assert.equal(stripJsComments(js), js);
  });

  test("commenti rimossi nel codice e in ${}, testo del template intatto", () => {
    const out = stripJsComments("const u = `http://x.it/${1/* c */+2} // testo /* t */`; // fine");
    assert.equal(out.trimEnd(), "const u = `http://x.it/${1+2} // testo /* t */`;");
  });

  for (const [name, js] of [
    ["template annidato", "const s = `a ${[1].map(x => `b${x}`).join('')} c`;"],
    ["graffa in stringa", "const s = `a ${ '}' + '//no' } // testo`;"],
    ["graffa in regex", "const s = `a ${ 'x}'.replace(/}/g, '//') } b`;"],
    ["graffa in commento", "const s = `a ${ 1 /* } */ } b`;"],
    ["righe vuote nel template annidato", "const s = `a ${ `x\n\ny` } b`;"],
  ]) {
    test(name, () => {
      const out = collapseBlankLines(stripJsComments(js));
      assert.equal(vm.runInNewContext(`${out}; s`), vm.runInNewContext(`${js}; s`));
    });
  }

  test("documento completo: lo script resta valido e senza commenti", () => {
    const html = "<!-- x --><script>\n// riga\nconst s = `exp-${1 + 1}`;\n</script>";
    const out = stripAllComments(html);
    assert.ok(!out.includes("<!--") && !out.includes("// riga"));
    assert.ok(out.includes("const s = `exp-${1 + 1}`;"));
  });
});
