import { describe, it, expect } from "vitest";
import { parseWikilinks } from "../../src/parsers/wikilink.js";
import type { Link } from "../../src/parsers/wikilink.js";

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

function onlyLink(body: string): Link {
  const links = parseWikilinks(body);
  expect(links).toHaveLength(1);
  return links[0];
}

// ──────────────────────────────────────────────
// Basic wikilinks
// ──────────────────────────────────────────────

describe("parseWikilinks — basic", () => {
  it("parses simple [[N]]", () => {
    const link = onlyLink("[[Note]]");
    expect(link).toMatchObject<Link>({
      raw: "[[Note]]",
      target: "Note",
      embed: false,
    });
    expect(link.heading).toBeUndefined();
    expect(link.block).toBeUndefined();
    expect(link.alias).toBeUndefined();
  });

  it("parses [[N|Alias]]", () => {
    const link = onlyLink("[[Note|My Alias]]");
    expect(link).toMatchObject({ target: "Note", alias: "My Alias", embed: false });
    expect(link.heading).toBeUndefined();
  });

  it("parses [[N#Heading]]", () => {
    const link = onlyLink("[[Note#Introduction]]");
    expect(link).toMatchObject({ target: "Note", heading: "Introduction", embed: false });
    expect(link.block).toBeUndefined();
    expect(link.alias).toBeUndefined();
  });

  it("parses chained headings [[N#H1#H2]] — keeps full chain string", () => {
    const link = onlyLink("[[Note#H1#H2]]");
    expect(link).toMatchObject({ target: "Note", heading: "H1#H2", embed: false });
  });

  it("parses [[N#^blockId]] — block ref, no heading", () => {
    const link = onlyLink("[[Note#^myBlock]]");
    expect(link).toMatchObject({ target: "Note", block: "myBlock", embed: false });
    expect(link.heading).toBeUndefined();
  });

  it("parses embed ![[N]]", () => {
    const link = onlyLink("![[Image]]");
    expect(link).toMatchObject({ raw: "![[Image]]", target: "Image", embed: true });
  });

  it("parses embed with heading ![[N#H]]", () => {
    const link = onlyLink("![[Note#Section]]");
    expect(link).toMatchObject({ target: "Note", heading: "Section", embed: true });
  });

  it("parses path in target [[Pasta/N]]", () => {
    const link = onlyLink("[[Pasta/SubFolder/Note]]");
    expect(link).toMatchObject({ target: "Pasta/SubFolder/Note", embed: false });
  });

  it("parses alias+heading combo [[N#H|A]]", () => {
    const link = onlyLink("[[Note#Heading|Alias]]");
    expect(link).toMatchObject({ target: "Note", heading: "Heading", alias: "Alias", embed: false });
    expect(link.block).toBeUndefined();
  });

  it("parses unicode and spaces in note name [[Minha Nota Ação]]", () => {
    const link = onlyLink("[[Minha Nota Ação]]");
    expect(link).toMatchObject({ target: "Minha Nota Ação", embed: false });
  });
});

// ──────────────────────────────────────────────
// Multiple links per line
// ──────────────────────────────────────────────

describe("parseWikilinks — multiple links", () => {
  it("extracts two links from same line", () => {
    const links = parseWikilinks("See [[Alpha]] and [[Beta|B]]");
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ target: "Alpha" });
    expect(links[1]).toMatchObject({ target: "Beta", alias: "B" });
  });

  it("handles mix of embed and normal link on same line", () => {
    const links = parseWikilinks("![[img.png]] and [[Note]]");
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ target: "img.png", embed: true });
    expect(links[1]).toMatchObject({ target: "Note", embed: false });
  });
});

// ──────────────────────────────────────────────
// Edge cases
// ──────────────────────────────────────────────

describe("parseWikilinks — edge cases", () => {
  it("returns [] for empty string", () => {
    expect(parseWikilinks("")).toEqual([]);
  });

  it("returns [] for body with no wikilinks", () => {
    expect(parseWikilinks("Just plain text.")).toEqual([]);
  });

  it("ignores unclosed [[ without matching ]]", () => {
    expect(parseWikilinks("unclosed [[Note")).toEqual([]);
  });

  it("ignores [[]] (empty target)", () => {
    expect(parseWikilinks("[[]]")).toEqual([]);
  });

  it("block ref wins over heading — block has no heading", () => {
    const link = onlyLink("[[Note#^blk123]]");
    expect(link.block).toBe("blk123");
    expect(link.heading).toBeUndefined();
  });
});

// ──────────────────────────────────────────────
// Code block / inline code exclusion
// ──────────────────────────────────────────────

describe("parseWikilinks — code exclusion", () => {
  it("ignores link inside fenced code block", () => {
    const body = "Before\n```\n[[Hidden]]\n```\nAfter [[Visible]]";
    const links = parseWikilinks(body);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ target: "Visible" });
  });

  it("ignores link inside fenced code block with language tag", () => {
    const body = "```typescript\nconst x = '[[Not a link]]';\n```\n[[Real]]";
    const links = parseWikilinks(body);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ target: "Real" });
  });

  it("ignores link inside inline code backtick", () => {
    const body = "Use `[[NotALink]]` to link. See [[ActualLink]].";
    const links = parseWikilinks(body);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ target: "ActualLink" });
  });

  it("handles multiple fenced blocks, only collects outside links", () => {
    const body = [
      "[[LinkA]]",
      "```",
      "[[Ignored1]]",
      "```",
      "[[LinkB]]",
      "```",
      "[[Ignored2]]",
      "```",
      "[[LinkC]]",
    ].join("\n");
    const links = parseWikilinks(body);
    expect(links.map((l) => l.target)).toEqual(["LinkA", "LinkB", "LinkC"]);
  });
});

// ──────────────────────────────────────────────
// Newline / multiline rejection (F2)
// ──────────────────────────────────────────────

describe("parseWikilinks — newline in target rejected", () => {
  it("does not parse [[Note\\nName]] as a valid link (LF in target)", () => {
    const links = parseWikilinks("[[Note\nName]]");
    expect(links).toHaveLength(0);
  });

  it("does not parse [[Note\\rName]] as a valid link (CR in target)", () => {
    const links = parseWikilinks("[[Note\rName]]");
    expect(links).toHaveLength(0);
  });

  it("does not parse [[Note\\r\\nName]] as a valid link (CRLF in target)", () => {
    const links = parseWikilinks("[[Note\r\nName]]");
    expect(links).toHaveLength(0);
  });
});

// ──────────────────────────────────────────────
// Empty block id and empty-target alias (F10/F11)
// ──────────────────────────────────────────────

describe("parseWikilinks — empty block id and empty-target alias", () => {
  it("[[Note#^]] with empty block id: target parsed, block is undefined (empty id discarded)", () => {
    // Obsidian treats #^ with nothing after as no block ref — block should be undefined
    const link = onlyLink("[[Note#^]]");
    expect(link.target).toBe("Note");
    expect(link.block).toBeUndefined();
    expect(link.heading).toBeUndefined();
  });

  it("[[|Alias]] with empty target: link is skipped entirely", () => {
    // The target is empty (before the pipe) — must be ignored per empty-target rule
    const links = parseWikilinks("[[|Alias]]");
    expect(links).toHaveLength(0);
  });
});

// ──────────────────────────────────────────────
// Input validation
// ──────────────────────────────────────────────

describe("parseWikilinks — input validation", () => {
  it("throws TypeError for non-string input (number)", () => {
    expect(() => parseWikilinks(42 as unknown as string)).toThrow(TypeError);
  });

  it("throws TypeError for non-string input (null)", () => {
    expect(() => parseWikilinks(null as unknown as string)).toThrow(TypeError);
  });

  it("throws TypeError for non-string input (object)", () => {
    expect(() => parseWikilinks({} as unknown as string)).toThrow(TypeError);
  });
});

// ──────────────────────────────────────────────
// raw field correctness
// ──────────────────────────────────────────────

describe("parseWikilinks — raw field", () => {
  it("raw includes [[ and ]] delimiters for normal link", () => {
    const link = onlyLink("text [[Note#H|Alias]] more");
    expect(link.raw).toBe("[[Note#H|Alias]]");
  });

  it("raw includes ![[...]] for embed", () => {
    const link = onlyLink("![[embed.png]]");
    expect(link.raw).toBe("![[embed.png]]");
  });
});
