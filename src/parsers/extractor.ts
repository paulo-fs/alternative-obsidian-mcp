import { parseWikilinks, type Link } from "./wikilink.js";

export type { Link };

export interface Heading {
  level: number;
  text: string;
}

export interface NoteMetadata {
  links: Link[];
  tags: string[];
  headings: Heading[];
}

/**
 * Strips fenced code blocks from body, replacing content with spaces to
 * preserve line positions. Used to prevent tag/heading extraction inside fences.
 */
function stripFencedCode(body: string): string {
  return body.replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length));
}

/**
 * Strips inline code spans (`...`) from body, replacing content with spaces.
 */
function stripInlineCode(s: string): string {
  return s.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
}

/**
 * Matches Obsidian inline tags: word boundary via whitespace/line-start,
 * then # followed by at least one letter/digit/underscore,
 * then optional continuation of letters/digits/underscore/hyphen/slash.
 *
 * Groups:
 *   1: the tag body (without #)
 *
 * Excludes: bare "#" (ATX heading marker where next char is space or end),
 *           "#" followed by "-" as first char (not a valid tag).
 */
const INLINE_TAG_RE = /(?:^|(?<=[^\w#]))#([A-Za-z0-9_][A-Za-z0-9_\-/]*)/gm;

/**
 * Matches ATX headings at line start (up to 6 #), capturing:
 *   1: the # characters (to determine level)
 *   2: the heading text (may have trailing #)
 */
const ATX_HEADING_RE = /^(#{1,6}) (.+)$/gm;

/**
 * Parses frontmatter `tags` field into an array of tag strings.
 * Accepts: string array, comma/space-separated string, or single string.
 * Strips leading "#" from each tag. Returns [] for unrecognised types.
 */
function parseFrontmatterTags(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((v): v is string => typeof v === "string")
      .map((t) => t.replace(/^#/, ""));
  }

  if (typeof raw === "string") {
    // Split on commas or whitespace
    return raw
      .split(/[\s,]+/)
      .map((t) => t.replace(/^#/, ""))
      .filter((t) => t.length > 0);
  }

  return [];
}

/**
 * Extracts metadata from a note body and its parsed frontmatter object.
 *
 * - links: all Obsidian wikilinks found by parseWikilinks (code-aware).
 * - tags: union of inline #tags in body + frontmatter tags field,
 *         deduped in first-seen order; tags inside code blocks are ignored.
 * - headings: ATX headings (#–######), text trimmed and trailing # stripped;
 *             headings inside fenced code blocks are ignored.
 */
export function extractMetadata(
  body: string,
  frontmatterObj: Record<string, unknown>
): NoteMetadata {
  if (typeof body !== "string") {
    throw new TypeError(
      `extractMetadata: body must be a string, got ${typeof body}`
    );
  }
  if (
    typeof frontmatterObj !== "object" ||
    frontmatterObj === null ||
    Array.isArray(frontmatterObj)
  ) {
    throw new TypeError(
      `extractMetadata: frontmatterObj must be a plain object`
    );
  }

  // ── Links ──────────────────────────────────────────────────────────────
  const links = parseWikilinks(body);

  // ── Tags ───────────────────────────────────────────────────────────────
  // Strip code regions so tags inside them are not matched.
  const bodyNoFence = stripFencedCode(body);
  const bodyNoCode = stripInlineCode(bodyNoFence);

  const seen = new Set<string>();
  const tags: string[] = [];

  function addTag(t: string): void {
    if (t.length > 0 && !seen.has(t)) {
      seen.add(t);
      tags.push(t);
    }
  }

  // Inline tags
  for (const match of bodyNoCode.matchAll(INLINE_TAG_RE)) {
    addTag(match[1]);
  }

  // Frontmatter tags
  for (const t of parseFrontmatterTags(frontmatterObj["tags"])) {
    addTag(t);
  }

  // ── Headings ───────────────────────────────────────────────────────────
  // Strip fenced code so headings inside fences are ignored.
  const headings: Heading[] = [];

  for (const match of bodyNoFence.matchAll(ATX_HEADING_RE)) {
    const level = match[1].length;
    // Trim and strip trailing #s (e.g. "Title ##" → "Title")
    const text = match[2].replace(/\s*#+\s*$/, "").trim();
    headings.push({ level, text });
  }

  return { links, tags, headings };
}
