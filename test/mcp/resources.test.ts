/**
 * TDD tests for MCP Resource registration (T061 — FR-25).
 *
 * Uses InMemoryTransport + Client to drive a real McpServer, same pattern as
 * server.test.ts. The resource template is:
 *   obsidian://{vault}/{path}
 *
 * Nested paths containing "/" are percent-encoded in the URI, e.g.:
 *   obsidian://v1/Folder%2FNote.md
 *
 * The handler decodes `path` via decodeURIComponent before passing to NoteService.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { VaultManager } from "../../src/core/vaultManager.js";
import { buildServer } from "../../src/mcp/server.js";
import type { AppConfig } from "../../src/core/config.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempVault(notes: { name: string; content: string }[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-resources-test-"));
  for (const note of notes) {
    const fullPath = path.join(root, note.name);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, note.content, "utf8");
  }
  return root;
}

function makeConfig(vaultPath: string, vaultId = "v1"): AppConfig {
  return {
    vaults: [{ id: vaultId, name: "Test Vault", path: vaultPath }],
    watch: { usePolling: false },
    http: { enabled: false, port: 0 },
  };
}

async function setupClientServer(vaultManager: VaultManager) {
  const server = buildServer(vaultManager);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(clientTransport);
  return { client, server };
}

// ---------------------------------------------------------------------------
// Cleanup tracking
// ---------------------------------------------------------------------------

let vaultDirs: string[] = [];
let managers: VaultManager[] = [];

afterEach(async () => {
  for (const mgr of managers) {
    mgr.close();
  }
  managers = [];
  for (const dir of vaultDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vaultDirs = [];
});

function createSetup(notes: { name: string; content: string }[]) {
  const vaultDir = makeTempVault(notes);
  vaultDirs.push(vaultDir);
  const mgr = new VaultManager(makeConfig(vaultDir));
  managers.push(mgr);
  return { vaultDir, mgr };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("MCP Resources — obsidian://{vault}/{path} template", () => {
  it("lists the resource template so clients can discover it", async () => {
    const { mgr } = createSetup([
      { name: "hello.md", content: "# Hello\nContent here." },
    ]);
    const { client } = await setupClientServer(mgr);

    const { resourceTemplates } = await client.listResourceTemplates();

    // Should include the obsidian:// template
    const template = resourceTemplates.find((t) =>
      t.uriTemplate.includes("obsidian://")
    );
    expect(template).toBeDefined();
    expect(template!.uriTemplate).toBe("obsidian://{vault}/{path}");

    await client.close();
  });

  it("reads a top-level note and returns its content as text", async () => {
    const { mgr } = createSetup([
      { name: "hello.md", content: "# Hello\nContent here." },
    ]);
    const { client } = await setupClientServer(mgr);

    const result = await client.readResource({
      uri: "obsidian://v1/hello.md",
    });

    expect(result.contents).toHaveLength(1);
    const item = result.contents[0]!;
    expect(item.uri).toBe("obsidian://v1/hello.md");
    // text should be a string (blob is a different content type)
    expect(typeof (item as { uri: string; text: string }).text).toBe("string");
    expect((item as { uri: string; text: string }).text).toContain("# Hello");

    await client.close();
  });

  it("reads a nested note with percent-encoded path (Folder%2FNote.md)", async () => {
    const { mgr } = createSetup([
      { name: "Folder/Note.md", content: "# Nested Note\nThis is nested." },
    ]);
    const { client } = await setupClientServer(mgr);

    // Nested paths: "/" inside {path} is percent-encoded as %2F
    const result = await client.readResource({
      uri: "obsidian://v1/Folder%2FNote.md",
    });

    expect(result.contents).toHaveLength(1);
    const item = result.contents[0]!;
    expect((item as { uri: string; text: string }).text).toContain("# Nested Note");

    await client.close();
  });

  it("throws / surfaces an error to the client when the note does not exist", async () => {
    const { mgr } = createSetup([
      { name: "exists.md", content: "# Exists" },
    ]);
    const { client } = await setupClientServer(mgr);

    await expect(
      client.readResource({ uri: "obsidian://v1/does-not-exist.md" })
    ).rejects.toThrow();

    await client.close();
  });

  it("throws / surfaces an error to the client for an unknown vault", async () => {
    const { mgr } = createSetup([
      { name: "note.md", content: "# Note" },
    ]);
    const { client } = await setupClientServer(mgr);

    await expect(
      client.readResource({ uri: "obsidian://no-such-vault/note.md" })
    ).rejects.toThrow();

    await client.close();
  });

  it("F5: rejects percent-encoded path traversal (..%2F..%2Fetc%2Fpasswd)", async () => {
    // safeJoin must block this: "..%2F..%2Fetc%2Fpasswd" decodes to "../../etc/passwd".
    // After decodeURIComponent, the path escapes the vault root → PathTraversalError.
    const { mgr } = createSetup([
      { name: "note.md", content: "# Note" },
    ]);
    const { client } = await setupClientServer(mgr);

    await expect(
      client.readResource({ uri: "obsidian://v1/..%2F..%2Fetc%2Fpasswd" })
    ).rejects.toThrow();

    await client.close();
  });
});
