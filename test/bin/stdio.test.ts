/**
 * T070 — stdio entrypoint smoke test.
 *
 * Spawns `tsx src/bin/stdio.ts` as a child process via StdioClientTransport,
 * connects a real MCP Client, and asserts the 15 tools are exposed and that
 * search returns results over a temp vault.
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

function makeTempVault(notes: { name: string; content: string }[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-stdio-test-"));
  for (const note of notes) {
    const fullPath = path.join(root, note.name);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, note.content, "utf8");
  }
  return root;
}

function writeTempConfig(vaultPath: string): string {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-stdio-cfg-"));
  const cfgPath = path.join(cfgDir, "vaults.config.json");
  const cfg = {
    vaults: [{ id: "test", name: "Test Vault", path: vaultPath }],
    watch: { usePolling: false },
    http: { enabled: false, port: 0 },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  return cfgPath;
}

// The 15 tools expected from buildServer / registerTools (FR-26 + FR-9..22)
const EXPECTED_TOOLS = [
  "list_vaults",
  "index_status",
  "search",
  "search_by_tag",
  "query",
  "get_backlinks",
  "get_outgoing_links",
  "get_related",
  "get_orphans",
  "get_broken_links",
  "read_note",
  "create_note",
  "update_note",
  "move_note",
  "delete_note",
];

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("stdio entrypoint (child-process smoke)", () => {
  let vaultPath: string;
  let cfgPath: string;
  let client: Client;
  let transport: StdioClientTransport;

  beforeAll(async () => {
    vaultPath = makeTempVault([
      {
        name: "alpha.md",
        content:
          "---\ntitle: Alpha Note\ntags: [research]\n---\n\nThis note is about alpha topics and important concepts.",
      },
      {
        name: "beta.md",
        content:
          "---\ntitle: Beta Note\n---\n\nThis note discusses beta topics. See also [[alpha]].",
      },
    ]);

    cfgPath = writeTempConfig(vaultPath);

    // Resolve tsx binary path (installed as devDependency)
    const projectRoot = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../.."
    );
    const tsxBin = path.join(projectRoot, "node_modules", ".bin", "tsx");
    const entrypoint = path.join(projectRoot, "src", "bin", "stdio.ts");

    transport = new StdioClientTransport({
      command: tsxBin,
      args: [entrypoint],
      env: {
        ...process.env,
        OBSIDIAN_MCP_CONFIG: cfgPath,
      },
    });

    client = new Client({ name: "stdio-smoke-test", version: "1.0.0" });
    await client.connect(transport);
  }, 30_000);

  afterAll(async () => {
    try {
      await client.close();
    } catch {
      // best-effort
    }
    // Cleanup temp dirs
    try {
      fs.rmSync(vaultPath, { recursive: true, force: true });
      fs.rmSync(path.dirname(cfgPath), { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });

  it("exposes exactly the 15 expected tools", async () => {
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name).sort();
    expect(names).toEqual([...EXPECTED_TOOLS].sort());
  });

  it("search returns results for a query matching vault content", async () => {
    const result = await client.callTool({
      name: "search",
      arguments: { vault: "test", query: "alpha topics", limit: 5 },
    });

    // Tool returns isError:false with content array
    expect(result.isError).toBeFalsy();
    expect(Array.isArray(result.content)).toBe(true);
    expect(result.content.length).toBeGreaterThan(0);

    // The text content should include path info for the alpha note
    const text = result.content.map((c: { type: string; text?: string }) => c.text ?? "").join("\n");
    expect(text).toMatch(/alpha/i);
  });

  it("list_vaults returns the test vault", async () => {
    const result = await client.callTool({ name: "list_vaults", arguments: {} });
    expect(result.isError).toBeFalsy();
    const text = result.content.map((c: { type: string; text?: string }) => c.text ?? "").join("\n");
    expect(text).toMatch(/test/i);
  });
});
