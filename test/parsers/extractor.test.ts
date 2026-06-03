import { describe, it, expect } from "vitest";
import { extractMetadata } from "../../src/parsers/extractor.js";
import type { NoteMetadata, Heading } from "../../src/parsers/extractor.js";
import type { Link } from "../../src/parsers/wikilink.js";

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

function meta(
  body: string,
  fm: Record<string, unknown> = {}
): NoteMetadata {
  return extractMetadata(body, fm);
}

// ──────────────────────────────────────────────
// Tags — inline
// ──────────────────────────────────────────────

describe("extractMetadata — inline tags", () => {
  it("captures a simple #tag at line start", () => {
    const { tags } = meta("#hello");
    expect(tags).toContain("hello");
  });

  it("captures #tag after whitespace", () => {
    const { tags } = meta("some text #world end");
    expect(tags).toContain("world");
  });

  it("captures multiple tags in body", () => {
    const { tags } = meta("Start #foo middle #bar end");
    expect(tags).toContain("foo");
    expect(tags).toContain("bar");
  });

  it("captures nested tag #a/b/c", () => {
    const { tags } = meta("note #a/b/c here");
    expect(tags).toContain("a/b/c");
  });

  it("ignores bare # that is a heading marker (not a tag)", () => {
    const { tags } = meta("# Not a tag\n## Also not");
    expect(tags).toHaveLength(0);
  });

  it("ignores # followed by space (heading-style)", () => {
    const { tags } = meta("text # notag");
    expect(tags).not.toContain("");
    expect(tags).not.toContain(" notag");
    expect(tags).toHaveLength(0);
  });

  it("ignores #tag inside fenced code block", () => {
    const body = "```\n#insideFence\n```\noutside #real";
    const { tags } = meta(body);
    expect(tags).not.toContain("insideFence");
    expect(tags).toContain("real");
  });

  it("ignores #tag inside inline code", () => {
    const body = "text `#inlineCode` and #actual";
    const { tags } = meta(body);
    expect(tags).not.toContain("inlineCode");
    expect(tags).toContain("actual");
  });

  it("returns empty tags for body with no tags", () => {
    const { tags } = meta("No tags here at all.");
    expect(tags).toHaveLength(0);
  });

  it("tag must start with a letter/digit/underscore (not just #)", () => {
    const { tags } = meta("## heading\n text #-invalid #valid");
    expect(tags).not.toContain("-invalid");
    expect(tags).toContain("valid");
  });

  // F1: tags after non-whitespace punctuation that Obsidian allows
  it("F1: captures #tag after opening paren — (#foo)", () => {
    const { tags } = meta("See (#foo) here");
    expect(tags).toContain("foo");
  });

  it("F1: captures #tag after closing paren — )#bar", () => {
    const { tags } = meta("(note)#bar continues");
    expect(tags).toContain("bar");
  });

  it("F1: captures #tag after > — >#bar", () => {
    const { tags } = meta(">#bar is valid");
    expect(tags).toContain("bar");
  });

  it("F1: still does NOT capture ## heading marker as tag", () => {
    const { tags } = meta("## Heading Text");
    expect(tags).toHaveLength(0);
  });

  it("F1: still does NOT capture #tag inside fenced code after paren context", () => {
    const body = "```\n(#insideFence)\n```\noutside (#real)";
    const { tags } = meta(body);
    expect(tags).not.toContain("insideFence");
    expect(tags).toContain("real");
  });

  it("F1: does NOT capture word#frag (word char before #)", () => {
    const { tags } = meta("word#fragment should not match");
    expect(tags).not.toContain("fragment");
  });
});

// ──────────────────────────────────────────────
// Tags — frontmatter
// ──────────────────────────────────────────────

describe("extractMetadata — frontmatter tags", () => {
  it("accepts tags as a string array", () => {
    const { tags } = meta("", { tags: ["alpha", "beta"] });
    expect(tags).toContain("alpha");
    expect(tags).toContain("beta");
  });

  it("accepts tags as a space-separated string", () => {
    const { tags } = meta("", { tags: "alpha beta gamma" });
    expect(tags).toContain("alpha");
    expect(tags).toContain("beta");
    expect(tags).toContain("gamma");
  });

  it("accepts tags as a comma-separated string", () => {
    const { tags } = meta("", { tags: "x,y,z" });
    expect(tags).toContain("x");
    expect(tags).toContain("y");
    expect(tags).toContain("z");
  });

  it("accepts tags as a single word string", () => {
    const { tags } = meta("", { tags: "single" });
    expect(tags).toContain("single");
  });

  it("strips leading # from frontmatter tags", () => {
    const { tags } = meta("", { tags: ["#withHash", "noHash"] });
    expect(tags).toContain("withHash");
    expect(tags).toContain("noHash");
    expect(tags).not.toContain("#withHash");
  });

  it("returns empty tags when frontmatter has no tags key", () => {
    const { tags } = meta("", { title: "No tags" });
    expect(tags).toHaveLength(0);
  });

  it("ignores non-string/non-array tags values gracefully", () => {
    const { tags } = meta("", { tags: 42 });
    expect(tags).toHaveLength(0);
  });
});

// ──────────────────────────────────────────────
// Tags — deduplication & merge
// ──────────────────────────────────────────────

describe("extractMetadata — tag deduplication", () => {
  it("deduplicates tags from body and frontmatter (first-seen order)", () => {
    const body = "#dup inline text";
    const { tags } = meta(body, { tags: ["dup", "unique"] });
    const dupCount = tags.filter((t) => t === "dup").length;
    expect(dupCount).toBe(1);
    expect(tags).toContain("unique");
  });

  it("preserves first-seen order (inline before frontmatter)", () => {
    const body = "#first text";
    const { tags } = meta(body, { tags: ["second"] });
    expect(tags[0]).toBe("first");
    expect(tags[1]).toBe("second");
  });

  it("deduplicates within frontmatter array", () => {
    const { tags } = meta("", { tags: ["dup", "dup", "other"] });
    const dupCount = tags.filter((t) => t === "dup").length;
    expect(dupCount).toBe(1);
  });
});

// ──────────────────────────────────────────────
// Headings
// ──────────────────────────────────────────────

describe("extractMetadata — headings", () => {
  it("captures H1 heading", () => {
    const { headings } = meta("# Title One");
    expect(headings).toContainEqual<Heading>({ level: 1, text: "Title One" });
  });

  it("captures H2 heading", () => {
    const { headings } = meta("## Title Two");
    expect(headings).toContainEqual<Heading>({ level: 2, text: "Title Two" });
  });

  it("captures H3 through H6", () => {
    const body = "### H3\n#### H4\n##### H5\n###### H6";
    const { headings } = meta(body);
    expect(headings).toContainEqual<Heading>({ level: 3, text: "H3" });
    expect(headings).toContainEqual<Heading>({ level: 4, text: "H4" });
    expect(headings).toContainEqual<Heading>({ level: 5, text: "H5" });
    expect(headings).toContainEqual<Heading>({ level: 6, text: "H6" });
  });

  it("strips trailing # from heading text (## Title ## → 'Title')", () => {
    const { headings } = meta("## Title ##");
    expect(headings).toContainEqual<Heading>({ level: 2, text: "Title" });
  });

  it("F2: strips trailing # without preceding space (## Title# → 'Title')", () => {
    const { headings } = meta("## Title#");
    expect(headings).toContainEqual<Heading>({ level: 2, text: "Title" });
  });

  it("F2: space-only heading (# ) does not crash and is simply not extracted (no text to capture)", () => {
    // ATX heading regex requires at least one non-space char after '# '; '# ' has none.
    // This is consistent with Obsidian behaviour — a heading needs actual text.
    const { headings } = meta("# ");
    // No heading extracted — does not crash
    expect(headings).toHaveLength(0);
  });

  it("trims whitespace from heading text", () => {
    const { headings } = meta("##   Spaced Title   ");
    expect(headings).toContainEqual<Heading>({ level: 2, text: "Spaced Title" });
  });

  it("ignores heading inside fenced code block", () => {
    const body = "```\n# inside fence\n```\n# outside";
    const { headings } = meta(body);
    expect(headings).not.toContainEqual<Heading>({ level: 1, text: "inside fence" });
    expect(headings).toContainEqual<Heading>({ level: 1, text: "outside" });
  });

  it("returns empty headings when body has no ATX headings", () => {
    const { headings } = meta("Just paragraph text.");
    expect(headings).toHaveLength(0);
  });

  it("multiple headings in correct order", () => {
    const body = "# A\n## B\n# C";
    const { headings } = meta(body);
    expect(headings).toHaveLength(3);
    expect(headings[0]).toEqual<Heading>({ level: 1, text: "A" });
    expect(headings[1]).toEqual<Heading>({ level: 2, text: "B" });
    expect(headings[2]).toEqual<Heading>({ level: 1, text: "C" });
  });
});

// ──────────────────────────────────────────────
// Links — delegation to parseWikilinks
// ──────────────────────────────────────────────

describe("extractMetadata — links delegation", () => {
  it("returns links from parseWikilinks (spot-check)", () => {
    const body = "See [[Note A]] and ![[embed.png]]";
    const { links } = meta(body);
    expect(links).toHaveLength(2);

    const wikilink = links.find((l) => l.target === "Note A");
    expect(wikilink).toBeDefined();
    expect(wikilink).toMatchObject<Partial<Link>>({
      target: "Note A",
      embed: false,
    });

    const embed = links.find((l) => l.target === "embed.png");
    expect(embed).toBeDefined();
    expect(embed).toMatchObject<Partial<Link>>({
      target: "embed.png",
      embed: true,
    });
  });

  it("returns empty links when body has no wikilinks", () => {
    const { links } = meta("No wikilinks here.");
    expect(links).toHaveLength(0);
  });

  it("links inside code fences are ignored (via parseWikilinks)", () => {
    const body = "```\n[[inside]]\n```\n[[outside]]";
    const { links } = meta(body);
    expect(links).toHaveLength(1);
    expect(links[0].target).toBe("outside");
  });
});

// ──────────────────────────────────────────────
// Input validation
// ──────────────────────────────────────────────

describe("extractMetadata — input validation", () => {
  it("throws TypeError for non-string body", () => {
    expect(() => extractMetadata(null as unknown as string, {})).toThrow(TypeError);
    expect(() => extractMetadata(42 as unknown as string, {})).toThrow(TypeError);
  });

  it("throws TypeError for non-object frontmatterObj", () => {
    expect(() => extractMetadata("", null as unknown as Record<string, unknown>)).toThrow(TypeError);
    expect(() => extractMetadata("", "str" as unknown as Record<string, unknown>)).toThrow(TypeError);
  });

  it("handles empty body and empty frontmatter gracefully", () => {
    const result = meta("", {});
    expect(result.links).toHaveLength(0);
    expect(result.tags).toHaveLength(0);
    expect(result.headings).toHaveLength(0);
  });
});
