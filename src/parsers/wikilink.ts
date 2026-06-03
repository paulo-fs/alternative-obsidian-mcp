export interface Link {
  raw: string;      // full matched text e.g. "![[N#H|Alias]]"
  target: string;   // note name/path part, e.g. "N" or "Pasta/N"
  heading?: string; // after # (not block); chained headings kept as "H1#H2"
  block?: string;   // after #^ (block id, without ^)
  alias?: string;   // after |
  embed: boolean;   // true if prefixed with !
}

/**
 * Strips fenced code blocks (```...```) and inline code (`...`) from a body string,
 * replacing them with whitespace of equal length to preserve character offsets.
 * This prevents wikilinks inside code from being parsed.
 */
function stripCode(body: string): string {
  // Strip fenced code blocks first (``` ... ```) — may span multiple lines.
  // Then strip inline code (` ... `) — single line spans only.
  let result = body.replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length));
  result = result.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
  return result;
}

/**
 * Matches wikilinks in Obsidian format:
 *   ![[target#anchor|alias]]   (embed)
 *   [[target#anchor|alias]]    (normal)
 *
 * Group 1: "!" or "" (embed prefix)
 * Group 2: inner content (everything between [[ and ]])
 */
const WIKILINK_RE = /(!?)\[\[([^\[\]\r\n]+?)\]\]/g;

/**
 * Parses all Obsidian wikilinks from a markdown body string.
 *
 * Rules:
 * - Links inside fenced code blocks (```) or inline code (`) are ignored.
 * - `[[N#^id]]` → block ref: block="id", heading=undefined.
 * - `[[N#H]]` → heading="H"; chained `[[N#H1#H2]]` → heading="H1#H2".
 * - `[[N#H|A]]` → heading="H", alias="A".
 * - Empty targets `[[]]` are ignored.
 * - Non-string input throws TypeError.
 */
export function parseWikilinks(body: string): Link[] {
  if (typeof body !== "string") {
    throw new TypeError(`parseWikilinks: expected string, got ${typeof body}`);
  }

  if (body.length === 0) return [];

  const stripped = stripCode(body);
  const links: Link[] = [];

  for (const match of stripped.matchAll(WIKILINK_RE)) {
    const embedPrefix = match[1]; // "!" or ""
    const inner = match[2];       // e.g. "Note#Heading|Alias"

    // Reconstruct raw from original body using match index
    const start = match.index!;
    const raw = body.slice(start, start + match[0].length);

    // Split alias off first (pipe is outermost separator)
    const pipeIdx = inner.indexOf("|");
    const beforePipe = pipeIdx === -1 ? inner : inner.slice(0, pipeIdx);
    const alias = pipeIdx === -1 ? undefined : inner.slice(pipeIdx + 1) || undefined;

    // Split target and anchor on first #
    const hashIdx = beforePipe.indexOf("#");
    const target = hashIdx === -1 ? beforePipe : beforePipe.slice(0, hashIdx);
    const anchor = hashIdx === -1 ? undefined : beforePipe.slice(hashIdx + 1);

    // Empty target → skip (e.g. [[]])
    if (!target) continue;

    let heading: string | undefined;
    let block: string | undefined;

    if (anchor !== undefined) {
      if (anchor.startsWith("^")) {
        // Block ref: #^id
        block = anchor.slice(1) || undefined;
      } else {
        // Heading (may be chained: H1#H2 → keep full string)
        heading = anchor || undefined;
      }
    }

    links.push({
      raw,
      target,
      ...(heading !== undefined && { heading }),
      ...(block !== undefined && { block }),
      ...(alias !== undefined && { alias }),
      embed: embedPrefix === "!",
    });
  }

  return links;
}
