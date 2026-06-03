/**
 * NoteService — transactional CRUD for notes (T035–T039, FR-18..22, AC-4, AC-5).
 *
 * Responsibilities:
 *   read   – parse note from disk, resolve links via LinkResolver.
 *   create – write new note, validate no collision, index.
 *   update – lossless frontmatter patch and/or body replacement, index.
 *   move   – atomic filesystem rename + backlink rewrite with rollback (AC-4).
 *   delete – remove file, remove from index (backlinkers become broken automatically).
 *
 * Security: ALL file paths go through safeJoin (AC-7 / NFR-4).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { stringify as yamlStringify } from "yaml";
import { safeJoin } from "../core/pathGuard.js";
import { splitNote, patchFrontmatter } from "../parsers/frontmatter.js";
import { parseWikilinks } from "../parsers/wikilink.js";
import type { IndexRepository } from "../index/repository.js";
import type { Indexer } from "../index/indexer.js";
import type { LinkResolver } from "../resolver/linkResolver.js";

// ---------------------------------------------------------------------------
// Internal helper: reassemble fences + body from splitNote output.
// ---------------------------------------------------------------------------

/** Returns true if `raw` begins with a frontmatter fence (`---` at column 0). */
const HAS_FM_RE = /^---\r?\n/;

/**
 * Given the raw YAML between fences (from splitNote) and whether the original
 * had a frontmatter block at all, produces the fence block string to prepend.
 * Empty frontmatter (`---\n---\n`) is preserved as-is.
 */
function buildFmBlock(frontmatterRaw: string, hasFmBlock: boolean): string {
  if (!hasFmBlock) return "";
  // Empty FM block (---\n---\n): frontmatterRaw === ""
  if (frontmatterRaw === "") return "---\n---\n";
  return `---\n${frontmatterRaw}\n---\n`;
}

// ---------------------------------------------------------------------------
// Public contract types (downstream T060 depends — do not change signatures)
// ---------------------------------------------------------------------------

export interface ResolvedLink {
  target: string;
  dstPath: string | null;
  heading?: string;
  block?: string;
  embed: boolean;
}

export interface ReadResult {
  path: string;
  content: string;
  frontmatter: Record<string, unknown>;
  body: string;
  links: ResolvedLink[];
}

// ---------------------------------------------------------------------------
// NoteService
// ---------------------------------------------------------------------------

export class NoteService {
  private readonly repo: IndexRepository;
  private readonly indexer: Indexer;
  private readonly resolver: LinkResolver;
  private readonly vaultRoot: string;

  constructor(
    repo: IndexRepository,
    indexer: Indexer,
    resolver: LinkResolver,
    vaultRoot: string
  ) {
    this.repo = repo;
    this.indexer = indexer;
    this.resolver = resolver;
    this.vaultRoot = vaultRoot;
  }

  // -------------------------------------------------------------------------
  // read (FR-18)
  // -------------------------------------------------------------------------

  read(relPath: string): ReadResult {
    const absPath = safeJoin(this.vaultRoot, relPath);

    let content: string;
    try {
      content = fs.readFileSync(absPath, "utf8");
    } catch {
      throw new Error(`NoteService.read: note not found: ${relPath}`);
    }

    const { frontmatterObj, body } = splitNote(content);
    const parsedLinks = parseWikilinks(body);

    const links: ResolvedLink[] = parsedLinks.map((l) => ({
      target: l.target,
      dstPath: this.resolver.resolve(l.target, relPath),
      ...(l.heading !== undefined && { heading: l.heading }),
      ...(l.block !== undefined && { block: l.block }),
      embed: l.embed,
    }));

    return { path: relPath, content, frontmatter: frontmatterObj, body, links };
  }

  // -------------------------------------------------------------------------
  // create (FR-19)
  // -------------------------------------------------------------------------

  async create(
    relPath: string,
    content: string,
    frontmatter?: Record<string, unknown>
  ): Promise<void> {
    const absPath = safeJoin(this.vaultRoot, relPath);

    if (fs.existsSync(absPath)) {
      throw new Error(`NoteService.create: file already exists: ${relPath}`);
    }

    // Ensure parent directories exist
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    // Compose final content: prepend frontmatter block if provided
    let finalContent = content;
    if (frontmatter && Object.keys(frontmatter).length > 0) {
      // Stringify the frontmatter object as YAML
      const yamlStr = yamlStringify(frontmatter);
      finalContent = `---\n${yamlStr}---\n${content}`;
    }

    fs.writeFileSync(absPath, finalContent, "utf8");

    // Index the new note (also un-breaks inbound links to this path)
    await this.indexer.reindexIncremental([relPath]);
  }

  // -------------------------------------------------------------------------
  // update (FR-20, AC-5)
  // -------------------------------------------------------------------------

  async update(
    relPath: string,
    opts: { body?: string; frontmatter?: Record<string, unknown> }
  ): Promise<void> {
    const absPath = safeJoin(this.vaultRoot, relPath);

    let raw: string;
    try {
      raw = fs.readFileSync(absPath, "utf8");
    } catch {
      throw new Error(`NoteService.update: note not found: ${relPath}`);
    }

    let result = raw;

    // Apply frontmatter patch first (lossless AST edit, preserves comments/order — AC-5).
    // splitNote uses { cache: false } so every call is a fresh gray-matter parse.
    if (opts.frontmatter !== undefined) {
      result = patchFrontmatter(result, opts.frontmatter);
    }

    // Apply body replacement: keep the frontmatter fences intact, replace the body.
    // splitNote is cache-safe (cache:false), so we use it directly here.
    if (opts.body !== undefined) {
      const hasFmBlock = HAS_FM_RE.test(result);
      const { frontmatterRaw } = splitNote(result);
      result = `${buildFmBlock(frontmatterRaw, hasFmBlock)}${opts.body}`;
    }

    fs.writeFileSync(absPath, result, "utf8");
    await this.indexer.reindexIncremental([relPath]);
  }

  // -------------------------------------------------------------------------
  // move (FR-21, AC-4) — TRANSACTIONAL with filesystem-level rollback
  // -------------------------------------------------------------------------

  async move(from: string, to: string): Promise<void> {
    const absFrom = safeJoin(this.vaultRoot, from);
    const absTo = safeJoin(this.vaultRoot, to);

    // 1. Pre-condition checks
    if (!fs.existsSync(absFrom)) {
      throw new Error(`NoteService.move: source not found: ${from}`);
    }
    if (fs.existsSync(absTo)) {
      throw new Error(`NoteService.move: destination already exists: ${to}`);
    }

    // 2. Capture backlinker paths BEFORE moving
    const backlinkers = this.repo.backlinks(from);

    // 3. Build in-memory backup: original raw contents of the moved file + every backlinker
    //    so we can restore on any failure.
    const backup = new Map<string, string>();
    backup.set(absFrom, fs.readFileSync(absFrom, "utf8"));
    for (const bl of backlinkers) {
      const blAbs = safeJoin(this.vaultRoot, bl);
      backup.set(blAbs, fs.readFileSync(blAbs, "utf8"));
    }

    // Helper: compute the new wikilink target string for a moved note.
    // We use the path without .md extension (relative-looking targets stay relative,
    // bare-name targets stay bare). Strategy: if old target was path-form (had '/'),
    // keep path form with new path; if bare name, use new basename without .md.
    const newTargetFor = (oldTarget: string): string => {
      if (oldTarget.includes("/")) {
        // Path-form: replace with the new rel path minus .md
        return to.replace(/\.md$/i, "");
      }
      // Bare-name: use the new basename without .md
      return path.basename(to, ".md");
    };

    // Helper: rewrite a link's raw text to point to the new target.
    // Preserves embed prefix (!), alias (|), heading (#H), block (#^id).
    const rewriteLink = (link: ReturnType<typeof parseWikilinks>[0]): string => {
      const embedPrefix = link.embed ? "!" : "";
      const newTarget = newTargetFor(link.target);

      let anchor = "";
      if (link.block !== undefined) {
        anchor = `#^${link.block}`;
      } else if (link.heading !== undefined) {
        anchor = `#${link.heading}`;
      }

      const aliasPart = link.alias !== undefined ? `|${link.alias}` : "";
      return `${embedPrefix}[[${newTarget}${anchor}${aliasPart}]]`;
    };

    let movedSucceeded = false;

    try {
      // 4a. Rename file on disk: mkdir -p parent of destination first
      fs.mkdirSync(path.dirname(absTo), { recursive: true });
      fs.renameSync(absFrom, absTo);
      movedSucceeded = true;

      // 4b. Rewrite each backlinker file.
      //     For every wikilink in the backlinker whose resolved target === `from`,
      //     replace the raw link text with the rewritten form.
      for (const bl of backlinkers) {
        const blAbs = safeJoin(this.vaultRoot, bl);
        const blRaw = backup.get(blAbs)!;

        // splitNote is cache-safe (cache:false) — use it to split body from fences.
        const hasFmBlock = HAS_FM_RE.test(blRaw);
        const { frontmatterRaw, body } = splitNote(blRaw);

        const links = parseWikilinks(body);

        // Collect links that resolve to `from`; replace their raw text with new form.
        // Replace all occurrences of each link's raw text (split/join handles multiple).
        const linksToRewrite = links.filter(
          (l) => this.resolver.resolve(l.target, bl) === from
        );

        let newBody = body;
        for (const link of linksToRewrite) {
          const newRaw = rewriteLink(link);
          newBody = newBody.split(link.raw).join(newRaw);
        }

        // Reassemble: keep frontmatter fences byte-exact, replace body
        const newFileContent = `${buildFmBlock(frontmatterRaw, hasFmBlock)}${newBody}`;

        fs.writeFileSync(blAbs, newFileContent, "utf8");
      }
    } catch (err) {
      // 5. Rollback: restore all files from the backup map.
      //    This is filesystem-level rollback — DB is updated after FS success.

      // Restore backlinker files (those that were written before the failure)
      for (const [absPath, originalContent] of backup) {
        if (absPath === absFrom) continue; // handle the moved file separately below
        try {
          fs.writeFileSync(absPath, originalContent, "utf8");
        } catch {
          // Best-effort restore; cannot do more without another fs layer
        }
      }

      // Restore the moved file: rename back if the rename succeeded, or leave as-is
      if (movedSucceeded) {
        try {
          fs.renameSync(absTo, absFrom);
        } catch {
          // Last resort: write the original content back to absFrom
          try {
            fs.writeFileSync(absFrom, backup.get(absFrom)!, "utf8");
          } catch {
            // Cannot recover further; error will propagate
          }
        }
      }

      throw err;
    }

    // 6. After FS success: update the index for all affected paths.
    //    reindexIncremental handles add (new path on disk) and delete (old path gone).
    await this.indexer.reindexIncremental([from, to, ...backlinkers]);
  }

  // -------------------------------------------------------------------------
  // delete (FR-22)
  // -------------------------------------------------------------------------

  async delete(relPath: string): Promise<void> {
    const absPath = safeJoin(this.vaultRoot, relPath);

    if (!fs.existsSync(absPath)) {
      throw new Error(`NoteService.delete: note not found: ${relPath}`);
    }

    fs.unlinkSync(absPath);

    // reindexIncremental: file is now absent → deleteNote from DB + breaks inbound links
    await this.indexer.reindexIncremental([relPath]);
  }
}
