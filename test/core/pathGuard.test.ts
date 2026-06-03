import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { safeJoin, PathTraversalError } from "../../src/core/pathGuard.js";

/**
 * Resolve the canonical (realpath) form of a path under a vault root.
 * safeJoin always returns paths resolved against the canonical vault root,
 * so tests must compare against the same canonical base.
 * On macOS, os.tmpdir() returns /tmp which is a symlink to /private/tmp.
 */
function canonicalJoin(base: string, ...parts: string[]): string {
  return path.resolve(fs.realpathSync(base), ...parts);
}

// Helper: create a real temp dir on disk so realpath works
function makeTmpVault(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pathguard-test-"));
}

describe("safeJoin", () => {
  let vaultRoot: string;

  beforeEach(() => {
    vaultRoot = makeTmpVault();
  });

  afterEach(() => {
    fs.rmSync(vaultRoot, { recursive: true, force: true });
  });

  // ── Happy paths ──────────────────────────────────────────────────────────

  it("accepts a normal nested relative path", () => {
    const result = safeJoin(vaultRoot, "Folder/Note.md");
    expect(result).toBe(canonicalJoin(vaultRoot, "Folder/Note.md"));
  });

  it("accepts path equal to vault root (empty string)", () => {
    const result = safeJoin(vaultRoot, "");
    expect(result).toBe(canonicalJoin(vaultRoot));
  });

  it("accepts unicode and spaces in filename", () => {
    const rel = "My Notes/résumé — 2024.md";
    const result = safeJoin(vaultRoot, rel);
    expect(result).toBe(canonicalJoin(vaultRoot, rel));
  });

  it("accepts a nested path that does not exist yet (create scenario)", () => {
    // The path doesn't exist on disk; validation is lexical + parent realpath
    const result = safeJoin(vaultRoot, "new-dir/new-note.md");
    expect(result).toBe(canonicalJoin(vaultRoot, "new-dir/new-note.md"));
  });

  it("accepts path with redundant dots that resolve inside root", () => {
    const result = safeJoin(vaultRoot, "a/../b/note.md");
    expect(result).toBe(canonicalJoin(vaultRoot, "b/note.md"));
  });

  // ── Traversal rejections ─────────────────────────────────────────────────

  it("rejects classic ../.. traversal (../../etc/passwd)", () => {
    expect(() => safeJoin(vaultRoot, "../../etc/passwd")).toThrow(
      PathTraversalError,
    );
  });

  it("rejects absolute relPath (/etc/passwd)", () => {
    expect(() => safeJoin(vaultRoot, "/etc/passwd")).toThrow(
      PathTraversalError,
    );
  });

  it("accepts Windows-style path as a relative filename on POSIX (resolves inside vault)", () => {
    // On POSIX, "C:\\windows\\system32" is not an absolute path — path.isAbsolute
    // returns false. path.resolve treats it as a relative filename component,
    // so it resolves to <vaultRoot>/C:\windows\system32, which IS inside the vault.
    // The guard must accept it (not throw) on POSIX.
    const result = safeJoin(vaultRoot, "C:\\windows\\system32");
    expect(result).toBe(canonicalJoin(vaultRoot, "C:\\windows\\system32"));
  });

  // ── Boundary (sibling-prefix) check ─────────────────────────────────────

  it("rejects sibling vault with matching prefix (/tmp/vault → /tmp/vault-evil)", () => {
    // vaultRoot is something like /tmp/pathguard-test-XYZ
    // We construct a relPath that resolves to /tmp/pathguard-test-XYZ-evil/x
    // Naive startsWith would pass if not checking separator boundary.
    // relPath that would resolve to <vaultRoot>-evil/note.md using only ../
    // from vaultRoot: go up one dir, then into sibling
    const parent = path.dirname(vaultRoot);
    const siblingName = path.basename(vaultRoot) + "-evil";
    const relToSibling = path.relative(vaultRoot, path.join(parent, siblingName, "note.md"));
    // relToSibling = "../pathguard-test-XYZ-evil/note.md"
    expect(() => safeJoin(vaultRoot, relToSibling)).toThrow(PathTraversalError);
  });

  it("rejects path that resolves exactly to the parent of vault root", () => {
    expect(() => safeJoin(vaultRoot, "..")).toThrow(PathTraversalError);
  });

  // ── Symlink escape ───────────────────────────────────────────────────────

  it("rejects symlink inside vault that points outside vault root", () => {
    // Create a target outside the vault
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideFile, "secret");

    // Create symlink inside vault pointing to the outside file
    const symlinkPath = path.join(vaultRoot, "evil-link.md");
    fs.symlinkSync(outsideFile, symlinkPath);

    try {
      // Asking for "evil-link.md" — lexically inside, but realpath escapes
      expect(() => safeJoin(vaultRoot, "evil-link.md")).toThrow(
        PathTraversalError,
      );
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("rejects symlink dir inside vault whose subtree points outside", () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "outside-dir-"));
    fs.writeFileSync(path.join(outsideDir, "note.md"), "content");

    const symlinkDir = path.join(vaultRoot, "linked-folder");
    fs.symlinkSync(outsideDir, symlinkDir);

    try {
      expect(() => safeJoin(vaultRoot, "linked-folder/note.md")).toThrow(
        PathTraversalError,
      );
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  // ── Missing vault root ───────────────────────────────────────────────────

  it("throws plain Error (not PathTraversalError) when vault root does not exist", () => {
    const missingRoot = "/tmp/obsidian-mcp-nonexistent-vault-root-xyz";
    expect(() => safeJoin(missingRoot, "note.md")).toThrow(
      /vault root does not exist/i,
    );
    // Must NOT be a PathTraversalError — it's a configuration error, not an attack
    let caught: unknown;
    try {
      safeJoin(missingRoot, "note.md");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(PathTraversalError);
  });

  // ── Error type ───────────────────────────────────────────────────────────

  it("throws PathTraversalError (not generic Error) on traversal", () => {
    let caught: unknown;
    try {
      safeJoin(vaultRoot, "../../etc/passwd");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(PathTraversalError);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as PathTraversalError).message).toMatch(/traversal/i);
  });
});
