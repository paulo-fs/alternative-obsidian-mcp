import matter from "gray-matter";
import { parseDocument, stringify } from "yaml";

export interface SplitNote {
  frontmatterRaw: string;
  frontmatterObj: Record<string, unknown>;
  body: string;
}

/**
 * Splits an Obsidian note into its frontmatter and body parts without
 * reserializing — lossless split for downstream patching (T013).
 *
 * `frontmatterRaw`: the raw YAML text between the `---` fences, excluding the
 * fences themselves. Empty string when no frontmatter is present.
 * `frontmatterObj`: the parsed YAML object. Empty `{}` when none present or
 * when the frontmatter block is present but contains invalid YAML (graceful
 * degradation — the note is still indexed with body and links intact).
 * `body`: everything after the closing `---` fence, byte-preserved.
 */
export function splitNote(raw: string): SplitNote {
  if (typeof raw !== "string") {
    throw new TypeError(`splitNote expects a string, got ${typeof raw}`);
  }

  // gray-matter handles CRLF, empty blocks, and thematic breaks in the body
  // correctly — it only treats the very first `---` block as frontmatter.
  // { cache: false } prevents gray-matter's internal per-content cache from
  // returning a cache hit where .matter (non-enumerable) is undefined.
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed = matter(raw, { cache: false } as any);

    // parsed.matter is the raw YAML text between the fences. Gray-matter returns
    // undefined when the input is empty, and "" when the FM block is empty
    // (`---\n---`). When present and non-empty, gray-matter prepends exactly one
    // '\n' before the content — we strip only that leading newline to get clean raw.
    const rawMatter: string = parsed.matter ?? "";
    const frontmatterRaw: string =
      rawMatter.length > 0 ? rawMatter.replace(/^\n/, "") : "";

    // parsed.data is always an object; gray-matter returns {} for empty/missing FM.
    const frontmatterObj: Record<string, unknown> = parsed.data as Record<
      string,
      unknown
    >;

    // parsed.content is the body with a leading newline stripped by gray-matter.
    // We want the body exactly as it appears after the closing fence, so we trim
    // the single leading newline that gray-matter removes.
    const body: string = parsed.content;

    return { frontmatterRaw, frontmatterObj, body };
  } catch {
    // gray-matter threw (e.g. YAMLException from invalid YAML like unquoted `[...]`).
    // Graceful degradation: lexically split the frontmatter fence ourselves so the
    // note body and links are still indexed. frontmatterObj is {} (unparseable).
    return lexicalSplit(raw);
  }
}

/**
 * Fallback lexical split used when gray-matter/js-yaml throws on invalid YAML.
 *
 * Algorithm:
 *   1. If `raw` does not start with `---\n` (or `---\r\n`), there is no
 *      frontmatter fence — return the whole content as body.
 *   2. Otherwise scan lines for the closing fence (a line that is exactly
 *      `---` or `---\r`).  The inner text is `frontmatterRaw`; everything
 *      after the closing fence line (including its trailing newline) is `body`.
 *   3. If no closing fence is found, treat the whole content as body with
 *      empty frontmatter (the opening `---` was not a real FM delimiter).
 *
 * `frontmatterObj` is always `{}` in this path — the YAML was not parseable.
 */
function lexicalSplit(raw: string): SplitNote {
  const OPEN_LF = "---\n";
  const OPEN_CRLF = "---\r\n";

  const hasFence = raw.startsWith(OPEN_LF) || raw.startsWith(OPEN_CRLF);
  if (!hasFence) {
    return { frontmatterRaw: "", frontmatterObj: {}, body: raw };
  }

  // Find the start of the inner block (after the opening fence line).
  const innerStart = raw.indexOf("\n") + 1; // skip past "---\n"

  // Scan lines for the closing fence: a line that is exactly "---" (LF or CRLF).
  const lines = raw.split("\n");
  // lines[0] is "---" (the opening fence); find the next "---" line.
  let closingLineIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]!.replace(/\r$/, ""); // strip trailing CR for CRLF
    if (trimmed === "---") {
      closingLineIdx = i;
      break;
    }
  }

  if (closingLineIdx === -1) {
    // No closing fence found — not a real frontmatter block.
    return { frontmatterRaw: "", frontmatterObj: {}, body: raw };
  }

  // frontmatterRaw: the text between the two fence lines, excluding the fences.
  // Reconstruct from lines to avoid off-by-one with CRLF.
  const innerLines = lines.slice(1, closingLineIdx);
  const frontmatterRaw = innerLines.join("\n").replace(/\r$/, ""); // trim trailing CR if any

  // body: everything after the closing fence line + its newline.
  // The closing fence's newline is the "\n" that joined lines[closingLineIdx].
  // Rejoin the remaining lines.
  const bodyLines = lines.slice(closingLineIdx + 1);
  const body = bodyLines.join("\n");

  return { frontmatterRaw, frontmatterObj: {}, body };
}

/**
 * Losslessly patches frontmatter fields in a raw note string (AC-5 / FR-20).
 *
 * Strategy: parse the frontmatter block as a `yaml` Document AST so that
 * comments, key order, and formatting of untouched keys are preserved. Only
 * the changed keys are mutated on the AST; the body is reused byte-for-byte.
 *
 * Empty-block decision: when all keys are deleted (or there were none to
 * begin with) and `changes` has no additions, the frontmatter fences are
 * removed entirely and only the body is returned. This keeps the file clean
 * and avoids a dangling `---\n---\n` artefact.
 *
 * Reassembly: `---\n` + serialized YAML + `---\n` + body.
 *
 * @param raw     Full note text (may or may not contain a frontmatter block).
 * @param changes Keys to set. A value of `undefined` deletes that key.
 */
export function patchFrontmatter(
  raw: string,
  changes: Record<string, unknown>
): string {
  if (typeof raw !== "string") {
    throw new TypeError(`patchFrontmatter: raw must be a string, got ${typeof raw}`);
  }
  if (changes === null || typeof changes !== "object" || Array.isArray(changes)) {
    throw new TypeError(`patchFrontmatter: changes must be a plain object`);
  }

  const { frontmatterRaw, body } = splitNote(raw);
  const hasExistingFm = frontmatterRaw !== "";
  // hasAdditions: count only keys whose value is NOT undefined (deletions-only → false).
  const hasAdditions = Object.values(changes).some((v) => v !== undefined);
  const hasAnyChange = Object.keys(changes).length > 0;

  // No frontmatter and nothing to add — return raw untouched.
  if (!hasExistingFm && !hasAdditions) {
    return raw;
  }

  // If there's existing frontmatter but all changes are deletions of keys that don't exist
  // and there are no additions, and changes is empty — return raw untouched.
  if (!hasAnyChange) {
    return raw;
  }

  // Parse the existing YAML (or an empty document) as an AST to preserve
  // comments and formatting on untouched nodes.
  const doc = parseDocument(frontmatterRaw);

  // Apply each change to the AST.
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) {
      doc.delete(key);
    } else {
      doc.set(key, value);
    }
  }

  // Detect empty document via AST, not serialized string.
  // doc.contents is null/undefined for a null doc; a map with no pairs is also empty.
  const jsonVal = doc.toJSON() as unknown;
  const isEmptyDoc =
    doc.contents == null ||
    (jsonVal !== null &&
      typeof jsonVal === "object" &&
      !Array.isArray(jsonVal) &&
      Object.keys(jsonVal as Record<string, unknown>).length === 0);

  if (isEmptyDoc) {
    // Return body only, dropping the fences. Body is byte-preserved as-is;
    // gray-matter strips one leading '\n' already, so we do NOT strip again.
    return body;
  }

  // Serialize the updated AST. `yaml` stringify appends a trailing '\n'.
  const serialized = stringify(doc);

  return `---\n${serialized}---\n${body}`;
}
