/**
 * T081 — End-to-end golden vault test.
 *
 * Vault structure (test/fixtures/vault/):
 *
 *   hub.md          — hub note; linked by spoke-a, spoke-b, spoke-c, sub/deep
 *                     has outgoing links: [[spoke-a]], [[spoke-b]], [[spoke-c|alias]],
 *                     [[spoke-a#Details]], [[spoke-a#^blk1]], ![[spoke-b]],
 *                     [[nonexistent-note]] (BROKEN)
 *   spoke-a.md      — links to [[hub]], [[spoke-b]]
 *   spoke-b.md      — links to [[hub]]
 *   spoke-c.md      — links to [[hub]], [[sub/deep]]; inline tags #inline-tag #nested/child
 *   orphan.md       — ORPHAN: no wikilinks in or out
 *   sub/deep.md     — links to [[hub]]
 *   .obsidian/      — must be ignored by indexer (contains app.json)
 *
 * Backlink graph for hub.md:
 *   spoke-a, spoke-b, spoke-c, sub/deep → hub
 *
 * The fixture is copied to a TEMP directory before every suite so mutations
 * (create/update/move/delete) do NOT affect the committed fixture.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const FIXTURE_VAULT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../fixtures/vault"
);

const PROJECT_ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../.."
);

/** Deep-copies the fixture vault to a temp dir and returns the temp root. */
function copyFixtureVault(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-e2e-vault-"));
  copyDirRecursive(FIXTURE_VAULT, tmpRoot);
  return tmpRoot;
}

function copyDirRecursive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function writeTempConfig(vaultPath: string): string {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-e2e-cfg-"));
  const cfgPath = path.join(cfgDir, "vaults.config.json");
  const cfg = {
    vaults: [{ id: "golden", name: "Golden Vault", path: vaultPath }],
    watch: { usePolling: false },
    http: { enabled: false, port: 0 },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  return cfgPath;
}

/** Parses the JSON text from the first content block. */
function parseResult(result: { content: { type: string; text?: string }[] }): unknown {
  const text = result.content.map((c) => c.text ?? "").join("");
  return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("E2E golden vault (T081)", () => {
  let tmpVault: string;
  let cfgPath: string;
  let client: Client;
  let transport: StdioClientTransport;

  const VAULT = "golden";

  // Number of .md files in the fixture (excluding .obsidian/):
  // hub, spoke-a, spoke-b, spoke-c, orphan, sub/deep = 6
  const FIXTURE_NOTE_COUNT = 6;

  beforeAll(async () => {
    tmpVault = copyFixtureVault();
    cfgPath = writeTempConfig(tmpVault);

    const tsxBin = path.join(PROJECT_ROOT, "node_modules", ".bin", "tsx");
    const entrypoint = path.join(PROJECT_ROOT, "src", "bin", "stdio.ts");

    transport = new StdioClientTransport({
      command: tsxBin,
      args: [entrypoint],
      env: {
        ...process.env,
        OBSIDIAN_MCP_CONFIG: cfgPath,
      },
    });

    client = new Client({ name: "e2e-golden-vault", version: "1.0.0" });
    await client.connect(transport);
  }, 40_000);

  afterAll(async () => {
    try {
      await client.close();
    } catch {
      // best-effort
    }
    try {
      fs.rmSync(tmpVault, { recursive: true, force: true });
      fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });

  // -------------------------------------------------------------------------
  // 1. list_vaults
  // -------------------------------------------------------------------------
  it("list_vaults includes the golden fixture vault", async () => {
    const result = await client.callTool({ name: "list_vaults", arguments: {} });
    expect(result.isError).toBeFalsy();
    const vaults = parseResult(result) as { id: string; name: string }[];
    expect(Array.isArray(vaults)).toBe(true);
    const ids = vaults.map((v) => v.id);
    expect(ids).toContain(VAULT);
  });

  // -------------------------------------------------------------------------
  // 2. index_status — note count matches fixture, .obsidian/ excluded
  // -------------------------------------------------------------------------
  it("index_status reports the correct note count (excludes .obsidian/)", async () => {
    const result = await client.callTool({
      name: "index_status",
      arguments: { vault: VAULT },
    });
    expect(result.isError).toBeFalsy();
    const status = parseResult(result) as { notes: number; lastFullSync: number | null };
    expect(status.notes).toBe(FIXTURE_NOTE_COUNT);
    expect(typeof status.lastFullSync).toBe("number");
  });

  // -------------------------------------------------------------------------
  // 3. search — ranked hit + .obsidian/ dummy NOT indexed
  // -------------------------------------------------------------------------
  it("search returns a ranked snippet hit for 'central hub'", async () => {
    const result = await client.callTool({
      name: "search",
      arguments: { vault: VAULT, query: "central hub connects spokes", limit: 5 },
    });
    expect(result.isError).toBeFalsy();
    const hits = parseResult(result) as { path: string; title: string; score: number; snippet: string }[];
    expect(Array.isArray(hits)).toBe(true);
    expect(hits.length).toBeGreaterThan(0);
    // hub.md mentions "central hub" and "spokes" in body
    const paths = hits.map((h) => h.path);
    expect(paths.some((p) => p.includes("hub"))).toBe(true);
    // Ensure the hit has the expected shape (NFR-1 — no full file content)
    const first = hits[0];
    expect(typeof first.path).toBe("string");
    expect(typeof first.score).toBe("number");
    expect(typeof first.snippet).toBe("string");
  });

  it("search handles hyphenated query (knowledge-base) without crashing (F1)", async () => {
    // hub.md has tag "knowledge-base" and body text "knowledge-base topics".
    // After F1 fix, sanitizeFtsQuery wraps the token in quotes so FTS5 doesn't
    // parse '-' as column syntax.
    const result = await client.callTool({
      name: "search",
      arguments: { vault: VAULT, query: "knowledge-base", limit: 5 },
    });
    expect(result.isError).toBeFalsy();
    const hits = parseResult(result) as { path: string }[];
    // hub.md body contains "knowledge-base" — must be in results
    expect(hits.some((h) => h.path.includes("hub"))).toBe(true);
  });

  it("search does NOT return .obsidian/ dummy content", async () => {
    const result = await client.callTool({
      name: "search",
      arguments: { vault: VAULT, query: "legacyEditor", limit: 10 },
    });
    expect(result.isError).toBeFalsy();
    const hits = parseResult(result) as { path: string }[];
    // .obsidian/app.json should never appear in search results
    const hasObsidian = hits.some((h) => h.path.includes(".obsidian"));
    expect(hasObsidian).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 4. read_note — content + resolved links
  // -------------------------------------------------------------------------
  it("read_note returns hub.md content with frontmatter and resolved links", async () => {
    const result = await client.callTool({
      name: "read_note",
      arguments: { vault: VAULT, path: "hub.md" },
    });
    expect(result.isError).toBeFalsy();
    const note = parseResult(result) as {
      path: string;
      content: string;
      frontmatter: Record<string, unknown>;
      body: string;
      links: { target: string; dstPath: string | null }[];
    };
    expect(note.path).toBe("hub.md");
    expect(note.frontmatter["title"]).toBe("Hub Note");
    expect(Array.isArray(note.frontmatter["tags"])).toBe(true);
    expect(note.frontmatter["status"]).toBe("active");
    // Links should include at least spoke-a and spoke-b (resolved)
    const resolved = note.links.filter((l) => l.dstPath !== null).map((l) => l.dstPath);
    expect(resolved.some((p) => p?.includes("spoke-a"))).toBe(true);
    expect(resolved.some((p) => p?.includes("spoke-b"))).toBe(true);
    // The broken link to nonexistent-note should have dstPath === null
    const broken = note.links.find((l) => l.target === "nonexistent-note");
    expect(broken).toBeDefined();
    expect(broken!.dstPath).toBeNull();
  });

  // -------------------------------------------------------------------------
  // 5. search_by_tag
  // -------------------------------------------------------------------------
  it("search_by_tag 'spoke' returns spoke-a, spoke-b, spoke-c", async () => {
    const result = await client.callTool({
      name: "search_by_tag",
      arguments: { vault: VAULT, tag: "spoke" },
    });
    expect(result.isError).toBeFalsy();
    const refs = parseResult(result) as { path: string }[];
    const paths = refs.map((r) => r.path);
    expect(paths.some((p) => p.includes("spoke-a"))).toBe(true);
    expect(paths.some((p) => p.includes("spoke-b"))).toBe(true);
    expect(paths.some((p) => p.includes("spoke-c"))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 6. query — frontmatter status filter
  // -------------------------------------------------------------------------
  it("query by frontmatter status=done returns spoke-c", async () => {
    const result = await client.callTool({
      name: "query",
      arguments: { vault: VAULT, frontmatter: { status: "done" } },
    });
    expect(result.isError).toBeFalsy();
    const refs = parseResult(result) as { path: string }[];
    const paths = refs.map((r) => r.path);
    expect(paths.some((p) => p.includes("spoke-c"))).toBe(true);
    // hub/spoke-a/spoke-b/sub-deep are 'active', orphan is 'draft'
    expect(paths.some((p) => p.includes("hub"))).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 7. get_backlinks — hub has 4 backlinkers
  // -------------------------------------------------------------------------
  it("get_backlinks for hub.md returns all 4 linkers", async () => {
    const result = await client.callTool({
      name: "get_backlinks",
      arguments: { vault: VAULT, path: "hub.md" },
    });
    expect(result.isError).toBeFalsy();
    const backlinks = parseResult(result) as string[];
    // spoke-a, spoke-b, spoke-c, sub/deep all link to hub
    expect(backlinks.some((p) => p.includes("spoke-a"))).toBe(true);
    expect(backlinks.some((p) => p.includes("spoke-b"))).toBe(true);
    expect(backlinks.some((p) => p.includes("spoke-c"))).toBe(true);
    expect(backlinks.some((p) => p.includes("deep"))).toBe(true);
    expect(backlinks.length).toBe(4);
  });

  // -------------------------------------------------------------------------
  // 8. get_related — depth 2 from spoke-b reaches sub/deep (via hub)
  // -------------------------------------------------------------------------
  it("get_related depth=2 from spoke-b reaches sub/deep (2nd degree)", async () => {
    const result = await client.callTool({
      name: "get_related",
      arguments: { vault: VAULT, path: "spoke-b.md", depth: 2 },
    });
    expect(result.isError).toBeFalsy();
    const related = parseResult(result) as string[];
    // Depth 1: hub (spoke-b → hub), spoke-a (hub → spoke-a)
    // Depth 2 expands hub's neighbors: spoke-a, spoke-c, sub/deep
    expect(related.some((p) => p.includes("hub"))).toBe(true);
    expect(related.some((p) => p.includes("deep"))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 9. get_broken_links — nonexistent-note from hub.md
  // -------------------------------------------------------------------------
  it("get_broken_links lists the broken link from hub.md", async () => {
    const result = await client.callTool({
      name: "get_broken_links",
      arguments: { vault: VAULT },
    });
    expect(result.isError).toBeFalsy();
    const broken = parseResult(result) as { src: string; dstRaw: string }[];
    const fromHub = broken.filter((b) => b.src.includes("hub"));
    expect(fromHub.length).toBeGreaterThan(0);
    // dstRaw is the raw wikilink text as stored (e.g. "[[nonexistent-note]]")
    expect(fromHub.some((b) => b.dstRaw.includes("nonexistent-note"))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 10. get_orphans — orphan.md has no connections
  // -------------------------------------------------------------------------
  it("get_orphans includes orphan.md", async () => {
    const result = await client.callTool({
      name: "get_orphans",
      arguments: { vault: VAULT },
    });
    expect(result.isError).toBeFalsy();
    const orphans = parseResult(result) as string[];
    expect(orphans.some((p) => p.includes("orphan"))).toBe(true);
    // hub is well connected — not an orphan
    expect(orphans.some((p) => p.includes("hub"))).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 11. create_note + read_note round-trip
  // -------------------------------------------------------------------------
  it("create_note then read_note round-trip works", async () => {
    const createResult = await client.callTool({
      name: "create_note",
      arguments: {
        vault: VAULT,
        path: "new-note.md",
        content: "This is a brand new note.",
        frontmatter: { title: "New Note", status: "draft" },
      },
    });
    expect(createResult.isError).toBeFalsy();
    const created = parseResult(createResult) as { created: string };
    expect(created.created).toBe("new-note.md");

    const readResult = await client.callTool({
      name: "read_note",
      arguments: { vault: VAULT, path: "new-note.md" },
    });
    expect(readResult.isError).toBeFalsy();
    const note = parseResult(readResult) as {
      path: string;
      frontmatter: Record<string, unknown>;
      body: string;
    };
    expect(note.path).toBe("new-note.md");
    expect(note.frontmatter["title"]).toBe("New Note");
    expect(note.frontmatter["status"]).toBe("draft");
    expect(note.body).toContain("brand new note");
  });

  // -------------------------------------------------------------------------
  // 12. update_note — frontmatter patch, others preserved
  // -------------------------------------------------------------------------
  it("update_note patches frontmatter field without touching body (AC-5)", async () => {
    const updateResult = await client.callTool({
      name: "update_note",
      arguments: {
        vault: VAULT,
        path: "orphan.md",
        frontmatter: { status: "active" },
      },
    });
    expect(updateResult.isError).toBeFalsy();

    const readResult = await client.callTool({
      name: "read_note",
      arguments: { vault: VAULT, path: "orphan.md" },
    });
    expect(readResult.isError).toBeFalsy();
    const note = parseResult(readResult) as {
      frontmatter: Record<string, unknown>;
      body: string;
    };
    // Updated field
    expect(note.frontmatter["status"]).toBe("active");
    // Other frontmatter fields preserved
    expect(note.frontmatter["title"]).toBe("Orphan Note");
    expect(Array.isArray(note.frontmatter["tags"])).toBe(true);
    // Body untouched
    expect(note.body).toContain("completely isolated");
  });

  // -------------------------------------------------------------------------
  // 13. move_note + backlink rewrite (AC-4)
  // -------------------------------------------------------------------------
  it("move_note hub.md → archive/hub.md rewrites backlinks and introduces no new broken links (AC-4)", async () => {
    // 1. Move the hub note
    const moveResult = await client.callTool({
      name: "move_note",
      arguments: { vault: VAULT, from: "hub.md", to: "archive/hub.md" },
    });
    expect(moveResult.isError).toBeFalsy();
    const moved = parseResult(moveResult) as { moved: { from: string; to: string } };
    expect(moved.moved.from).toBe("hub.md");
    expect(moved.moved.to).toBe("archive/hub.md");

    // 2. Backlinks should now point to archive/hub.md (old path gone)
    const backlinksResult = await client.callTool({
      name: "get_backlinks",
      arguments: { vault: VAULT, path: "archive/hub.md" },
    });
    expect(backlinksResult.isError).toBeFalsy();
    const backlinks = parseResult(backlinksResult) as string[];
    expect(backlinks.some((p) => p.includes("spoke-a"))).toBe(true);
    expect(backlinks.some((p) => p.includes("spoke-b"))).toBe(true);
    expect(backlinks.some((p) => p.includes("spoke-c"))).toBe(true);
    expect(backlinks.some((p) => p.includes("deep"))).toBe(true);

    // 3. Old path hub.md should have no backlinks anymore
    const oldBacklinks = await client.callTool({
      name: "get_backlinks",
      arguments: { vault: VAULT, path: "hub.md" },
    });
    expect(oldBacklinks.isError).toBeFalsy();
    const oldBl = parseResult(oldBacklinks) as string[];
    expect(oldBl.length).toBe(0);

    // 4. Search should reflect new path (AC-1: works with Obsidian closed)
    const searchResult = await client.callTool({
      name: "search",
      arguments: { vault: VAULT, query: "central hub connects spokes", limit: 5 },
    });
    expect(searchResult.isError).toBeFalsy();
    const hits = parseResult(searchResult) as { path: string }[];
    // Should find the note at its new path
    expect(hits.some((h) => h.path.includes("archive/hub"))).toBe(true);
    // Old path should NOT appear
    expect(hits.every((h) => h.path !== "hub.md")).toBe(true);

    // 5. No NEW broken links introduced by the move
    //    (the existing nonexistent-note broken link pre-dated the move)
    const brokenResult = await client.callTool({
      name: "get_broken_links",
      arguments: { vault: VAULT },
    });
    expect(brokenResult.isError).toBeFalsy();
    const broken = parseResult(brokenResult) as { src: string; dstRaw: string }[];
    // hub.md itself no longer exists as a target → no linker can resolve it as broken
    // because all linkers were rewritten. Confirm none point to "hub" as raw target.
    const hubBroken = broken.filter(
      (b) => b.dstRaw === "hub" && !b.src.includes("archive")
    );
    expect(hubBroken.length).toBe(0);

    // 6. Verify that spoke-a's [[hub]] link resolves to the new path (AC-4).
    //    The move rewrite strategy keeps bare-name links (e.g. [[hub]]) when the
    //    basename stays the same — shortest-path resolver then finds archive/hub.md.
    //    Confirm spoke-a's links now resolve to archive/hub.md, not the old hub.md.
    const spokeARead = await client.callTool({
      name: "read_note",
      arguments: { vault: VAULT, path: "spoke-a.md" },
    });
    expect(spokeARead.isError).toBeFalsy();
    const spokeANote = parseResult(spokeARead) as {
      links: { target: string; dstPath: string | null }[];
    };
    const hubLink = spokeANote.links.find((l) => l.target === "hub");
    expect(hubLink).toBeDefined();
    // After move, [[hub]] should resolve to archive/hub.md (AC-4: no broken links introduced)
    expect(hubLink!.dstPath).toBe("archive/hub.md");
  });

  // -------------------------------------------------------------------------
  // 13b. move_note with DIFFERENT basename — wikilink TEXT is rewritten (F3/AC-4)
  // -------------------------------------------------------------------------
  it("move_note spoke-a.md → renamed-spoke.md rewrites wikilink text in backlinkers (F3)", async () => {
    // At this point hub.md has been moved to archive/hub.md (test 13).
    // archive/hub.md has outgoing links: [[spoke-a]], [[spoke-a#Details]], [[spoke-a#^blk1]]
    // Moving spoke-a to a different basename exercises the rename-rewrite path.

    // 1. Move spoke-a.md to renamed-spoke.md (different basename)
    const moveResult = await client.callTool({
      name: "move_note",
      arguments: { vault: VAULT, from: "spoke-a.md", to: "renamed-spoke.md" },
    });
    expect(moveResult.isError).toBeFalsy();
    const moved = parseResult(moveResult) as { moved: { from: string; to: string } };
    expect(moved.moved.from).toBe("spoke-a.md");
    expect(moved.moved.to).toBe("renamed-spoke.md");

    // 2. get_backlinks on NEW path returns the backlinkers (archive/hub.md linked to spoke-a)
    const backlinksResult = await client.callTool({
      name: "get_backlinks",
      arguments: { vault: VAULT, path: "renamed-spoke.md" },
    });
    expect(backlinksResult.isError).toBeFalsy();
    const backlinks = parseResult(backlinksResult) as string[];
    expect(backlinks.some((p) => p.includes("archive/hub"))).toBe(true);

    // 3. Read archive/hub.md and confirm the wikilink TEXT was rewritten from
    //    [[spoke-a]] to [[renamed-spoke]] (the bare-name rewrite path).
    const hubRead = await client.callTool({
      name: "read_note",
      arguments: { vault: VAULT, path: "archive/hub.md" },
    });
    expect(hubRead.isError).toBeFalsy();
    const hubNote = parseResult(hubRead) as {
      content: string;
      links: { target: string; dstPath: string | null }[];
    };
    // The raw content must NOT still say [[spoke-a]] — it should say [[renamed-spoke]]
    expect(hubNote.content).not.toContain("[[spoke-a]]");
    expect(hubNote.content).toContain("[[renamed-spoke");
    // The resolved link for renamed-spoke must point to renamed-spoke.md (not null)
    const renamedLink = hubNote.links.find((l) => l.target === "renamed-spoke");
    expect(renamedLink).toBeDefined();
    expect(renamedLink!.dstPath).toBe("renamed-spoke.md");

    // 4. get_backlinks on OLD path returns empty (old spoke-a.md path has no backlinkers)
    const oldBacklinks = await client.callTool({
      name: "get_backlinks",
      arguments: { vault: VAULT, path: "spoke-a.md" },
    });
    expect(oldBacklinks.isError).toBeFalsy();
    const oldBl = parseResult(oldBacklinks) as string[];
    expect(oldBl.length).toBe(0);

    // 5. No new broken links introduced by this rename
    const brokenResult = await client.callTool({
      name: "get_broken_links",
      arguments: { vault: VAULT },
    });
    expect(brokenResult.isError).toBeFalsy();
    const broken = parseResult(brokenResult) as { src: string; dstRaw: string }[];
    // No link should point to the old basename "spoke-a" anymore
    const spokeABroken = broken.filter((b) => b.dstRaw.includes("spoke-a"));
    expect(spokeABroken.length).toBe(0);
  });

  // -------------------------------------------------------------------------
  // 14. delete_note — inbound links become broken (AC-1)
  // -------------------------------------------------------------------------
  it("delete_note spoke-b.md makes its inbound links broken", async () => {
    // Before delete: hub (now at archive/hub) → spoke-b should be resolvable
    const beforeRead = await client.callTool({
      name: "read_note",
      arguments: { vault: VAULT, path: "archive/hub.md" },
    });
    expect(beforeRead.isError).toBeFalsy();
    const hubNote = parseResult(beforeRead) as {
      links: { target: string; dstPath: string | null }[];
    };
    const spokeBLink = hubNote.links.find((l) => l.target === "spoke-b");
    expect(spokeBLink).toBeDefined();
    expect(spokeBLink!.dstPath).not.toBeNull();

    // Delete spoke-b
    const deleteResult = await client.callTool({
      name: "delete_note",
      arguments: { vault: VAULT, path: "spoke-b.md" },
    });
    expect(deleteResult.isError).toBeFalsy();

    // After delete: spoke-b.md should no longer be readable
    const afterRead = await client.callTool({
      name: "read_note",
      arguments: { vault: VAULT, path: "spoke-b.md" },
    });
    expect(afterRead.isError).toBe(true);

    // The broken links list should now include links pointing to spoke-b
    const brokenResult = await client.callTool({
      name: "get_broken_links",
      arguments: { vault: VAULT },
    });
    expect(brokenResult.isError).toBeFalsy();
    const broken = parseResult(brokenResult) as { src: string; dstRaw: string }[];
    // archive/hub.md had [[spoke-b]] → now broken; spoke-a.md had [[spoke-b]] → now broken
    // dstRaw is the raw wikilink text (e.g. "[[spoke-b]]" or "![[spoke-b]]")
    const spokeBBroken = broken.filter((b) => b.dstRaw.includes("spoke-b"));
    expect(spokeBBroken.length).toBeGreaterThan(0);
  });
});
