import { describe, it, expect } from "vitest";
import { splitNote, patchFrontmatter } from "../../src/parsers/frontmatter.js";

describe("splitNote", () => {
  it("throws TypeError for non-string input", () => {
    expect(() => splitNote(null as unknown as string)).toThrow(TypeError);
    expect(() => splitNote(42 as unknown as string)).toThrow(TypeError);
    expect(() => splitNote(undefined as unknown as string)).toThrow(TypeError);
  });

  it("no frontmatter: returns empty obj, empty raw, body == input", () => {
    const input = "Just a plain note\nwith two lines.";
    const result = splitNote(input);
    expect(result.frontmatterObj).toEqual({});
    expect(result.frontmatterRaw).toBe("");
    expect(result.body).toBe(input);
  });

  it("valid frontmatter: parsed obj and correct body", () => {
    const input = "---\ntitle: Hello\nstatus: draft\n---\nBody text here.";
    const result = splitNote(input);
    expect(result.frontmatterObj).toEqual({ title: "Hello", status: "draft" });
    // frontmatterRaw is the YAML between fences, leading/trailing newlines stripped
    expect(result.frontmatterRaw).toBe("title: Hello\nstatus: draft");
    expect(result.body).toBe("Body text here.");
  });

  it("frontmatter with YAML comments: obj parsed, comments live in raw", () => {
    const input = "---\n# This is a comment\ntitle: My Note\n---\nContent.";
    const result = splitNote(input);
    expect(result.frontmatterObj).toEqual({ title: "My Note" });
    // Raw must contain the comment
    expect(result.frontmatterRaw).toContain("# This is a comment");
    expect(result.body).toBe("Content.");
  });

  it("--- in body (thematic break) does NOT get mistaken for frontmatter fence", () => {
    const input = "---\ntitle: Test\n---\nParagraph one.\n\n---\n\nParagraph two.";
    const result = splitNote(input);
    expect(result.frontmatterObj).toEqual({ title: "Test" });
    // body should include the thematic break
    expect(result.body).toContain("---");
    expect(result.body).toContain("Paragraph two.");
  });

  it("CRLF line endings are handled correctly", () => {
    const input = "---\r\ntitle: CRLF Note\r\n---\r\nBody with CRLF.";
    const result = splitNote(input);
    expect(result.frontmatterObj).toEqual({ title: "CRLF Note" });
    expect(result.body).toContain("Body with CRLF.");
  });

  it("empty frontmatter block (--- then ---) yields empty obj", () => {
    const input = "---\n---\nBody after empty frontmatter.";
    const result = splitNote(input);
    expect(result.frontmatterObj).toEqual({});
    expect(result.frontmatterRaw).toBe("");
    expect(result.body).toBe("Body after empty frontmatter.");
  });

  it("frontmatter with list and nested values", () => {
    const input =
      "---\ntags:\n  - alpha\n  - beta\nmeta:\n  created: 2024-01-01\n  author: Paulo\n---\nContent.";
    const result = splitNote(input);
    expect(result.frontmatterObj).toEqual({
      tags: ["alpha", "beta"],
      meta: { created: new Date("2024-01-01"), author: "Paulo" },
    });
    expect(result.body).toBe("Content.");
  });

  it("frontmatter only, no body: body is empty string", () => {
    const input = "---\ntitle: Only FM\n---\n";
    const result = splitNote(input);
    expect(result.frontmatterObj).toEqual({ title: "Only FM" });
    expect(result.body).toBe("");
  });

  it("empty string input: all empty", () => {
    const result = splitNote("");
    expect(result.frontmatterObj).toEqual({});
    expect(result.frontmatterRaw).toBe("");
    expect(result.body).toBe("");
  });

  it("frontmatter block whose first YAML line after --- is blank — F7", () => {
    // The blank line is inside the FM block, not before the opening fence.
    // gray-matter's leading '\n' is stripped; the blank line is part of raw.
    const input = "---\n\ntitle: BlankFirst\n---\nBody.";
    const result = splitNote(input);
    // YAML parses fine despite the blank line
    expect(result.frontmatterObj).toEqual({ title: "BlankFirst" });
    // frontmatterRaw should contain the blank line and the title key
    expect(result.frontmatterRaw).toContain("title: BlankFirst");
    // Body is intact
    expect(result.body).toBe("Body.");
  });

  // MF1: invalid YAML in frontmatter (unquoted bracket) — must NOT throw; degrades gracefully
  it("MF1: invalid YAML frontmatter does NOT throw; returns empty obj and raw lines", () => {
    // Replicates the real-vault template: unquoted `[...]` triggers YAMLException in js-yaml
    const input =
      "---\ntitle: MOC — [FILL: nome do discovery]\narea: Projetos\n---\nBody text";
    expect(() => splitNote(input)).not.toThrow();
    const result = splitNote(input);
    // frontmatterObj must be empty (unparseable)
    expect(result.frontmatterObj).toEqual({});
    // frontmatterRaw must contain the raw lines so they are not silently lost
    expect(result.frontmatterRaw).toContain("title: MOC");
    expect(result.frontmatterRaw).toContain("area: Projetos");
    // Body is byte-preserved
    expect(result.body).toBe("Body text");
  });

  // MF2: invalid YAML with no closing fence — must NOT throw; whole content treated as body
  it("MF2: malformed frontmatter with no closing fence does NOT throw; body is full content", () => {
    const input = "---\ntitle: [FILL: x\narea: Projetos\nBody without a closing fence";
    expect(() => splitNote(input)).not.toThrow();
    const result = splitNote(input);
    // No closing fence → treat as no frontmatter: empty obj, empty raw, body == input
    expect(result.frontmatterObj).toEqual({});
    // body should contain the original content
    expect(result.body).toContain("Body without a closing fence");
  });

  // MF3: valid YAML frontmatter continues to work (regression check)
  it("MF3: valid YAML after MF tests still parses correctly (no regression)", () => {
    const input = "---\ntitle: Normal\nstatus: active\n---\nNormal body";
    const result = splitNote(input);
    expect(result.frontmatterObj).toEqual({ title: "Normal", status: "active" });
    expect(result.body).toBe("Normal body");
  });
});

describe("patchFrontmatter", () => {
  it("throws TypeError for non-string raw input", () => {
    expect(() => patchFrontmatter(null as unknown as string, {})).toThrow(TypeError);
  });

  it("throws TypeError for non-object changes", () => {
    expect(() => patchFrontmatter("", null as unknown as Record<string, unknown>)).toThrow(TypeError);
  });

  it("patch one field: that field changes; others keep original order and inline comments; body byte-identical", () => {
    const raw =
      "---\n" +
      "# section header\n" +
      "title: Old Title\n" +
      "status: draft # inline comment\n" +
      "count: 1\n" +
      "---\n" +
      "Body line 1.\nBody line 2.";

    const result = patchFrontmatter(raw, { title: "New Title" });

    // Changed field
    expect(result).toContain("title: New Title");
    // Untouched field with inline comment preserved
    expect(result).toContain("status: draft # inline comment");
    // Section header comment preserved
    expect(result).toContain("# section header");
    // Other field intact
    expect(result).toContain("count: 1");
    // Body byte-identical (everything after closing ---)
    expect(result.endsWith("---\nBody line 1.\nBody line 2.")).toBe(true);
    // Original order: title before status before count (key order preserved)
    const fmBlock = result.split("---\n")[1];
    const titleIdx = fmBlock.indexOf("title:");
    const statusIdx = fmBlock.indexOf("status:");
    const countIdx = fmBlock.indexOf("count:");
    expect(titleIdx).toBeLessThan(statusIdx);
    expect(statusIdx).toBeLessThan(countIdx);
  });

  it("add a brand-new field: appended, existing keys preserved", () => {
    const raw = "---\ntitle: Note\n---\nContent.";
    const result = patchFrontmatter(raw, { newField: "hello" });

    expect(result).toContain("title: Note");
    expect(result).toContain("newField: hello");
    expect(result.endsWith("---\nContent.")).toBe(true);
  });

  it("delete a field (value undefined): removed, others intact", () => {
    const raw = "---\ntitle: Keep\nstatus: draft\nauthor: Paulo\n---\nBody.";
    const result = patchFrontmatter(raw, { status: undefined });

    expect(result).toContain("title: Keep");
    expect(result).not.toContain("status:");
    expect(result).toContain("author: Paulo");
    expect(result.endsWith("---\nBody.")).toBe(true);
  });

  it("no frontmatter + non-empty changes: new block created, body intact", () => {
    const raw = "Plain note body.\nSecond line.";
    const result = patchFrontmatter(raw, { title: "New Note" });

    expect(result.startsWith("---\n")).toBe(true);
    expect(result).toContain("title: New Note");
    // Body intact after closing fence
    expect(result).toContain("---\nPlain note body.\nSecond line.");
  });

  it("no frontmatter + empty changes: returns raw unchanged", () => {
    const raw = "Just a plain note.";
    const result = patchFrontmatter(raw, {});
    expect(result).toBe(raw);
  });

  it("value types: string, number, boolean, array, nested object round-trip", () => {
    const raw = "---\ntitle: Test\n---\n";
    const result = patchFrontmatter(raw, {
      str: "hello",
      num: 42,
      flag: true,
      arr: ["a", "b"],
      nested: { x: 1 },
    });

    const { frontmatterObj } = splitNote(result);
    expect(frontmatterObj.str).toBe("hello");
    expect(frontmatterObj.num).toBe(42);
    expect(frontmatterObj.flag).toBe(true);
    expect(frontmatterObj.arr).toEqual(["a", "b"]);
    expect(frontmatterObj.nested).toEqual({ x: 1 });
  });

  it("deleting the last field: block removed entirely, body intact", () => {
    const raw = "---\nstatus: draft\n---\nBody only.";
    const result = patchFrontmatter(raw, { status: undefined });

    // No frontmatter fences remain
    expect(result.startsWith("---")).toBe(false);
    // Body is the entire result (may have leading newline stripped or not)
    expect(result.trim()).toBe("Body only.");
  });

  it("empty changes on note with frontmatter: returns raw unchanged", () => {
    const raw = "---\ntitle: Stable\n---\nBody.";
    const result = patchFrontmatter(raw, {});
    // No modifications to frontmatter; body untouched
    expect(result).toContain("title: Stable");
    expect(result.endsWith("---\nBody.")).toBe(true);
  });

  // F3: no-frontmatter + delete-only changes → returns body unchanged (no spurious block)
  it("F3: no frontmatter + delete-only changes: returns raw unchanged (no spurious block)", () => {
    const raw = "Plain note body.\nSecond line.";
    // All values are undefined — only deletions, nothing to add
    const result = patchFrontmatter(raw, { ghost: undefined });
    expect(result).toBe(raw);
    expect(result.startsWith("---")).toBe(false);
  });

  it("F3: existing frontmatter + delete-only changes that remove nothing: block preserved as-is", () => {
    const raw = "---\ntitle: Keep\n---\nBody.";
    // Deleting a key that doesn't exist — block should still be present and unchanged
    const result = patchFrontmatter(raw, { nonExistent: undefined });
    expect(result).toContain("title: Keep");
    expect(result.endsWith("---\nBody.")).toBe(true);
  });

  // F4: robust empty-doc detection — deleting last field via AST check
  it("F4: single-key frontmatter → delete that key → block removed, body intact", () => {
    const raw = "---\nonlyKey: value\n---\nBody line here.";
    const result = patchFrontmatter(raw, { onlyKey: undefined });

    // No frontmatter fences remain
    expect(result.startsWith("---")).toBe(false);
    expect(result).not.toContain("onlyKey");
    expect(result.trim()).toBe("Body line here.");
  });

  it("F4: multi-key frontmatter → delete all keys → block removed entirely", () => {
    const raw = "---\nfirst: a\nsecond: b\n---\nContent.";
    const result = patchFrontmatter(raw, { first: undefined, second: undefined });

    expect(result.startsWith("---")).toBe(false);
    expect(result.trim()).toBe("Content.");
  });

  // F5: body starting with \n\nReal content survives a last-field delete (no double-strip)
  it("F5: body blank-line preserved after last-field delete (no extra leading-newline strip)", () => {
    // gray-matter always strips exactly one leading '\n' from body, giving body = '\nReal content...'
    // when the raw has '\n\nReal content' after the closing fence.
    // The fix must NOT strip the remaining '\n' so the blank line is preserved in output.
    const raw = "---\nonly: field\n---\n\nReal content starts after blank line.";
    const result = patchFrontmatter(raw, { only: undefined });

    // No fences remain
    expect(result.startsWith("---")).toBe(false);
    // The leading '\n' (blank line) from gray-matter body is preserved — result starts with '\n'
    expect(result.startsWith("\n")).toBe(true);
    expect(result).toContain("Real content starts after blank line.");
    // The old (buggy) behaviour would strip the '\n' making it start directly with 'Real'
    expect(result.startsWith("Real")).toBe(false);
  });

  // F1 cache-safety: calling splitNote twice on identical content must return
  // correct frontmatterRaw both times (gray-matter cache bug).
  it("F1-cache: splitNote called twice on same content returns non-empty frontmatterRaw both times", () => {
    const raw = "---\ntitle: Cached\nstatus: draft\n---\nBody here.";
    const first = splitNote(raw);
    const second = splitNote(raw);
    // Both must return the actual YAML, not empty string
    expect(first.frontmatterRaw).toBe("title: Cached\nstatus: draft");
    expect(second.frontmatterRaw).toBe("title: Cached\nstatus: draft");
    expect(first.frontmatterObj).toEqual({ title: "Cached", status: "draft" });
    expect(second.frontmatterObj).toEqual({ title: "Cached", status: "draft" });
  });

  // F1 integration: splitNote then patchFrontmatter on the same string must not wipe existing fields
  it("F1-patch: patchFrontmatter after splitNote on same raw string preserves existing fields", () => {
    const raw = "---\ntitle: Original\nstatus: draft\n---\nBody.";
    // Call splitNote first (primes any cache)
    splitNote(raw);
    // Now patchFrontmatter (which internally calls splitNote again on same string)
    const patched = patchFrontmatter(raw, { newKey: 1 });
    // Existing fields must NOT be wiped
    expect(patched).toContain("title: Original");
    expect(patched).toContain("status: draft");
    expect(patched).toContain("newKey: 1");
  });

  // F14: zero-changes round-trip — comments survive, key order preserved
  it("F14: zero changes with comment in frontmatter: comment survives unchanged", () => {
    const raw =
      "---\n" +
      "# section comment\n" +
      "alpha: 1\n" +
      "beta: 2\n" +
      "---\n" +
      "Body.";
    const result = patchFrontmatter(raw, {});

    // Comment preserved
    expect(result).toContain("# section comment");
    // Keys preserved in order
    expect(result).toContain("alpha: 1");
    expect(result).toContain("beta: 2");
    const alphaIdx = result.indexOf("alpha:");
    const betaIdx = result.indexOf("beta:");
    expect(alphaIdx).toBeLessThan(betaIdx);
    // Body intact
    expect(result.endsWith("---\nBody.")).toBe(true);
  });
});
