import { test } from "node:test";
import assert from "node:assert/strict";

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import rehypeStringify from "rehype-stringify";
import { attach, bodyHash } from "remark-stay";

import rehypeStay from "../src/index.js";
import { attachIds } from "../src/emit.js";

/** Run the full bridge pipeline; return the HTML string. */
async function toHtml(md, options) {
  const out = await unified()
    .use(remarkParse)
    .use(rehypeStay, options)
    .use(remarkRehype)
    .use(rehypeStringify)
    .process(md);
  return String(out);
}

/** Parse to mdast only (for attachIds unit tests). */
function toMdast(md) {
  const proc = unified().use(remarkParse);
  return { tree: proc.parse(md), source: md };
}

test("trailing marker -> id on the paragraph element", async () => {
  const html = await toHtml("A para. <!-- stay:para1 -->");
  assert.match(html, /<p id="para1">/);
});

test("heading marker -> id on the heading element", async () => {
  const html = await toHtml("## A heading <!-- stay:head1 -->");
  assert.match(html, /<h2 id="head1">/);
});

test("marker-only chunk -> id on the preceding block", async () => {
  const html = await toHtml("A para.\n\n<!-- stay:chunk1 -->");
  assert.match(html, /<p id="chunk1">A para\.<\/p>/);
});

test("a leading byte-order mark leaves every id on its element", async () => {
  const html = await toHtml("\uFEFF# One <!-- stay:h1 -->\n\nTwo.\n\n<!-- stay:p1 -->\n");
  assert.match(html, /<h1 id="h1">One\s*<\/h1>/);
  assert.match(html, /<p id="p1">Two\.<\/p>/);
});

test("bytes emit the same ids and findings as text, whichever byte type holds them", async () => {
  const run = async (value) => {
    const file = await unified()
      .use(remarkParse)
      .use(rehypeStay, { annotate: true })
      .use(remarkRehype)
      .use(rehypeStringify)
      .process(value);
    return { html: String(file), stay: file.data.stay, messages: file.messages.map(String) };
  };
  const byteForms = (buffer) => {
    const padded = new Uint8Array(buffer.length + 5).fill(0x23);
    padded.set(buffer, 3);
    return {
      Buffer: buffer,
      Uint8Array: Uint8Array.from(buffer),
      "Uint8Array view": padded.subarray(3, 3 + buffer.length),
    };
  };
  // The stored hash covers the multi-byte text, so losing any of it adds a HASH_DRIFT to
  // the one DUPLICATE_ID. It does not cover the mark, which is no part of the document.
  const doc = (first, mark = "") =>
    Buffer.concat([
      Buffer.from(mark),
      first,
      Buffer.from(` <!-- stay:h1 hash=sha256:${bodyHash(first.toString())} -->\n\n`),
      Buffer.from("Two.\n\n<!-- stay:p1 -->\n\nThree. <!-- stay:p1 -->\n"),
    ]);
  const docs = {
    "no mark": doc(Buffer.from("# Caf\u00E9 \u{1F600}")),
    "one mark": doc(Buffer.from("# Caf\u00E9 \u{1F600}"), "\uFEFF"),
    "invalid UTF-8": doc(Buffer.concat([Buffer.from("# Bad "), Buffer.from([0xff, 0xe2, 0x82]), Buffer.from(".")])),
  };
  for (const [name, buffer] of Object.entries(docs)) {
    const text = await run(buffer.toString());
    assert.deepEqual(
      text.stay.attached.map((a) => [a.id, a.action]),
      [["h1", "set"], ["p1", "set"], ["p1", "skip-dup"]],
      name
    );
    assert.deepEqual(text.stay.findings.map((f) => f.code), ["DUPLICATE_ID"], name);
    for (const [form, value] of Object.entries(byteForms(buffer))) {
      const { html, stay, messages } = await run(value);
      assert.match(html, /id="h1"[^]*id="p1"/, `${name}, ${form}`);
      assert.deepEqual({ stay, messages }, { stay: text.stay, messages: text.messages }, `${name}, ${form}`);
    }
  }
});

test("two byte-order marks: a string keeps its ids, and bytes are refused", async () => {
  const md = "\uFEFF\uFEFFOne. <!-- stay:p1 -->\n";
  assert.match(await toHtml(md), /<p id="p1">\uFEFFOne\.\s*<\/p>/);
  await assert.rejects(toHtml(Buffer.from(md)), { name: "TypeError", message: /two byte-order marks/ });
});

test("a file with no value, or no bytes, emits nothing", async () => {
  for (const value of [undefined, "", new Uint8Array()]) {
    const file = await unified()
      .use(remarkParse)
      .use(rehypeStay, { annotate: true })
      .use(remarkRehype)
      .use(rehypeStringify)
      .process({ value });
    assert.equal(String(file), "");
    assert.deepEqual(file.data.stay, { attached: [], findings: [] });
    assert.deepEqual(file.messages, []);
  }
});

test("list marker -> id on the whole list (§5.1)", async () => {
  const html = await toHtml("- one\n- two\n<!-- stay:list1 -->");
  assert.match(html, /<ul id="list1">/);
});

test("child marker does not emit on its container; the parent stay does", () => {
  const md = "- child <!-- stay:child subhash=bogus -->\n<!-- stay:parent -->\n";
  const { tree, source } = toMdast(md);
  const { attached } = attachIds(tree, source);
  assert.deepEqual(attached.map((entry) => [entry.id, entry.action]), [["parent", "set"]]);
  assert.equal(tree.children[0].data.hProperties.id, "parent");
});

test("child marker does not claim an id needed by a later block stay", () => {
  const md = [
    "- child <!-- stay:same subhash=bogus -->",
    "",
    "Later block. <!-- stay:same -->",
  ].join("\n");
  const { tree, source } = toMdast(md);
  const { attached, findings } = attachIds(tree, source);
  assert.deepEqual(attached.map((entry) => [entry.id, entry.action]), [["same", "set"]]);
  assert.equal(tree.children[1].data.hProperties.id, "same");
  assert.ok(findings.some((finding) => finding.code === "DUPLICATE_ID"),
    "the lexical duplicate remains a lint finding");
});

test("a custom x-subhash key remains eligible for HTML id emission", () => {
  const md = "Extension. <!-- stay:extension x-subhash=sha256:abcd -->";
  const { tree, source } = toMdast(md);
  const { attached } = attachIds(tree, source);
  assert.deepEqual(attached.map((entry) => [entry.id, entry.action]), [["extension", "set"]]);
  assert.equal(tree.children[0].data.hProperties.id, "extension");
});

test("marker-shaped text inside a fence is never an id (§5.2)", async () => {
  const html = await toHtml("```js\n// <!-- stay:notamarker -->\nconst x = 1;\n```");
  assert.ok(!html.includes('id="notamarker"'), "fence-internal marker text must not emit an id");
});

test("marker comments are dropped from output (clean HTML, no allowDangerousHtml)", async () => {
  const html = await toHtml("A para. <!-- stay:p -->");
  assert.ok(!html.includes("<!--"), "no HTML comment should remain in output");
});

test("prefix is prepended to the emitted id", async () => {
  const html = await toHtml("A para. <!-- stay:p1 -->", { prefix: "stay-" });
  assert.match(html, /<p id="stay-p1">/);
});

test("orphan marker (no preceding block) emits no id and is reported", () => {
  const { tree, source } = toMdast("<!-- stay:orphan -->\n\n# later");
  const { attached, findings } = attachIds(tree, source);
  assert.ok(!attached.some((a) => a.action === "set"), "orphan must not set an id");
  assert.ok(findings.some((f) => f.code === "ORPHAN_MARKER" || /orphan/i.test(f.code) || /orphan/i.test(f.message)), "orphan should be a finding");
});

test("duplicate id across the doc: first emits, second is skip-dup, never duplicated", () => {
  const { tree, source } = toMdast("A. <!-- stay:dup -->\n\nB. <!-- stay:dup -->");
  const { attached } = attachIds(tree, source);
  const sets = attached.filter((a) => a.id === "dup" && a.action === "set");
  const skips = attached.filter((a) => a.id === "dup" && a.action === "skip-dup");
  assert.equal(sets.length, 1, "exactly one element gets the id");
  assert.equal(skips.length, 1, "the duplicate is skipped");
});

test("two stays on one block: first wins the element id, extra is skip-extra + warned", () => {
  const { tree, source } = toMdast("A para. <!-- stay:first --> <!-- stay:second -->");
  const { attached, findings } = attachIds(tree, source);
  const first = attached.find((a) => a.id === "first");
  const second = attached.find((a) => a.id === "second");
  assert.equal(first.action, "set");
  assert.equal(second.action, "skip-extra");
  assert.ok(findings.some((f) => f.code === "EXTRA_STAY"), "extra stay should warn");
});

test("idClash stay-wins overwrites an existing hProperties.id; keep-existing/skip do not", () => {
  for (const policy of ["stay-wins", "keep-existing", "skip"]) {
    const { tree, source } = toMdast("A para. <!-- stay:winner -->");
    // simulate an earlier plugin having set an id
    const para = tree.children[0];
    para.data = { hProperties: { id: "preexisting" } };
    const { attached } = attachIds(tree, source, { idClash: policy });
    const entry = attached.find((a) => a.id === "winner");
    if (policy === "stay-wins") {
      assert.equal(para.data.hProperties.id, "winner", "stay-wins overwrites");
      assert.equal(entry.action, "set");
    } else {
      assert.equal(para.data.hProperties.id, "preexisting", `${policy} keeps existing`);
      assert.equal(entry.action, "skip-clash");
    }
  }
});

test("link reference definitions: the stay is unemittable, and nothing is emitted", async () => {
  // A run is one block, so a marker inside it, below it or above it names all of it.
  // None of the definitions has an element, and the id must not land on a neighbour.
  for (const [run, line] of [
    ["[a]: /u\n<!-- stay:d -->\n", 4],
    ["[a]: /u\n[b]: /v\n\n<!-- stay:d -->\n", 6],
    ["[a]: /u\n<!-- stay:d -->\n[b]: /v\n", 4],
    ["<!-- stay:d -->\n[a]: /u\n[b]: /v\n", 3],
  ]) {
    const md = `One [a]. <!-- stay:p1 -->\n\n${run}\nTwo. <!-- stay:p2 -->\n`;
    const tree = unified().use(remarkParse).parse(md);
    const { attached, findings } = attachIds(tree, md);
    assert.deepEqual(attached.map((a) => [a.id, a.action, a.reason, a.nodeType]), [
      ["p1", "set", null, "paragraph"],
      ["d", "skip-unemittable", "definition-block", "definition"],
      ["p2", "set", null, "paragraph"],
    ]);
    assert.deepEqual(findings.map((f) => [f.level, f.code, f.id, f.line]), [["warn", "UNEMITTABLE", "d", line]]);
    assert.ok(tree.children.every((n) => n.type !== "definition" || n.data === undefined), "tree untouched");
    const html = await toHtml(md);
    assert.deepEqual([...html.matchAll(/id="([^"]*)"/g)].map((m) => m[1]), ["p1", "p2"], md);
  }
});

test("link reference definitions: every stay on a run is reported, and a prefix is applied", () => {
  const md = "[a]: /u\n<!-- stay:d -->\n[b]: /v\n<!-- stay:e -->\n";
  const { attached, findings } = attachIds(unified().use(remarkParse).parse(md), md, { prefix: "stay-" });
  assert.deepEqual(attached.map((a) => [a.id, a.action]), [
    ["stay-d", "skip-unemittable"], ["stay-e", "skip-unemittable"],
  ]);
  assert.deepEqual(findings.map((f) => f.code), ["UNEMITTABLE", "UNEMITTABLE"]);
});

test("raw HTML block: stay is skip-unemittable, no id, UNEMITTABLE warning", async () => {
  const md = "<div>raw block</div>\n<!-- stay:rawid -->";
  const { tree, source } = toMdast(md);
  const { attached, findings } = attachIds(tree, source);
  const entry = attached.find((a) => a.id === "rawid");
  assert.equal(entry.action, "skip-unemittable");
  assert.ok(findings.some((f) => f.code === "UNEMITTABLE"));
  const html = await toHtml(md);
  assert.ok(!html.includes('id="rawid"'), "raw HTML block must not emit an id");
});

test("clash then duplicate: a clash-skipped first occurrence still blocks a later duplicate", () => {
  // Block A's stay is clash-skipped (pre-existing id); block B repeats the same id.
  const { tree, source } = toMdast("A para. <!-- stay:dupx -->\n\nB para. <!-- stay:dupx -->");
  tree.children[0].data = { hProperties: { id: "preexisting" } };
  const { attached } = attachIds(tree, source, { idClash: "skip" });
  const a = attached.filter((x) => x.id === "dupx");
  assert.equal(a[0].action, "skip-clash", "first occurrence clash-skipped");
  assert.equal(a[1].action, "skip-dup", "later duplicate is skip-dup, never emitted");
  assert.ok(!a.some((x) => x.action === "set"), "the clashed id is never emitted on a later block");
});

test("two distinct stays on a clash-blocked block: extras report skip-clash, not skip-extra", () => {
  const { tree, source } = toMdast("A para. <!-- stay:one --> <!-- stay:two -->");
  tree.children[0].data = { hProperties: { id: "preexisting" } };
  const { attached } = attachIds(tree, source, { idClash: "keep-existing" });
  assert.equal(attached.find((a) => a.id === "one").action, "skip-clash");
  assert.equal(attached.find((a) => a.id === "two").action, "skip-clash");
});

test("clean-doc parity: emitted ids == remark-stay attach() ids (no dups/extras)", () => {
  const md = [
    "Intro. <!-- stay:a -->",
    "",
    "## Heading <!-- stay:b -->",
    "",
    "- one",
    "- two",
    "<!-- stay:c -->",
  ].join("\n");
  const { tree, source } = toMdast(md);
  const emitted = attachIds(tree, source).attached.filter((a) => a.action === "set").map((a) => a.id).sort();
  const fromAttach = attach(toMdast(md).tree, source).filter((s) => !s.orphan && !s.malformed).map((s) => s.id).sort();
  assert.deepEqual(emitted, fromAttach);
});
