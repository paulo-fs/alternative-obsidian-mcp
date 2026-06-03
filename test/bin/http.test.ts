/**
 * T071 — HTTP entrypoint tests (Streamable HTTP, security-critical).
 *
 * AC-8 / NFR-4: Bearer auth + 127.0.0.1 bind.
 * Tests a real server listening on 127.0.0.1 with an ephemeral port (port 0).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpApp, startHttp } from "../../src/bin/http.js";
import { VaultManager } from "../../src/core/vaultManager.js";
import type { AppConfig } from "../../src/core/config.js";
import type { HttpServerHandle } from "../../src/bin/http.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempVault(notes: { name: string; content: string }[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-http-test-"));
  for (const note of notes) {
    const fullPath = path.join(root, note.name);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, note.content, "utf8");
  }
  return root;
}

function makeConfig(vaultPath: string): AppConfig {
  return {
    vaults: [{ id: "v1", name: "Test Vault", path: vaultPath }],
    watch: { usePolling: false },
    http: { enabled: true, port: 0, token: "test-secret-token" },
  };
}

// Fixture notes
const NOTES = [
  {
    name: "alpha.md",
    content:
      "---\ntags:\n  - science\nstatus: draft\n---\n# Alpha\nThe alpha note links to [[beta]].",
  },
  {
    name: "beta.md",
    content: "# Beta\nBeta content about uniquephrase99.",
  },
];

const TOKEN = "test-secret-token";
const WRONG_TOKEN = "wrong-token";

// ---------------------------------------------------------------------------
// Suite — Auth middleware (AC-8 / NFR-4)
// ---------------------------------------------------------------------------

describe("HTTP server — auth middleware (AC-8 / NFR-4)", () => {
  let vaultDir: string;
  let manager: VaultManager;
  let handle: HttpServerHandle;
  let baseUrl: string;

  beforeAll(async () => {
    vaultDir = makeTempVault(NOTES);
    const cfg = makeConfig(vaultDir);
    manager = new VaultManager(cfg);
    handle = await startHttp(manager, { port: 0, token: TOKEN });
    baseUrl = `http://127.0.0.1:${handle.port}/mcp`;
  }, 30_000);

  afterAll(async () => {
    await handle.close();
    manager.close();
    fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  it("POST /mcp without Authorization header → 401 (AC-8)", async () => {
    const res = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      }),
    });
    expect(res.status).toBe(401);
    // Ensure MCP processing did NOT happen (no jsonrpc response)
    const text = await res.text();
    expect(text).not.toContain('"result"');
  });

  it("POST /mcp with wrong bearer token → 401 (AC-8)", async () => {
    const res = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WRONG_TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      }),
    });
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain('"result"');
  });

  it("POST /mcp with empty bearer token → 401 (AC-8)", async () => {
    const res = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer ",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Suite — Full MCP client flow with correct auth
// ---------------------------------------------------------------------------

describe("HTTP server — full MCP flow with correct Bearer token", () => {
  let vaultDir: string;
  let manager: VaultManager;
  let handle: HttpServerHandle;
  let client: Client;
  let transport: StreamableHTTPClientTransport;

  beforeAll(async () => {
    vaultDir = makeTempVault(NOTES);
    const cfg = makeConfig(vaultDir);
    manager = new VaultManager(cfg);
    handle = await startHttp(manager, { port: 0, token: TOKEN });

    transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${handle.port}/mcp`),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${TOKEN}` },
        },
      }
    );
    client = new Client({ name: "http-test-client", version: "1.0.0" });
    await client.connect(transport);
  }, 30_000);

  afterAll(async () => {
    try {
      await client.close();
    } catch {
      // best-effort
    }
    await handle.close();
    manager.close();
    fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  it("lists exactly 15 tools (FR-24)", async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(15);
    const names = tools.map((t) => t.name).sort();
    expect(names).toContain("search");
    expect(names).toContain("read_note");
    expect(names).toContain("list_vaults");
  });

  it("search returns results via HTTP transport", async () => {
    const result = await client.callTool({
      name: "search",
      arguments: { vault: "v1", query: "uniquephrase99" },
    });
    expect(result.isError).toBeFalsy();
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const hits = JSON.parse(text) as { path: string }[];
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.path).toBe("beta.md");
  });
});

// ---------------------------------------------------------------------------
// Suite — concurrent requests (F1: no "Already connected" error)
// ---------------------------------------------------------------------------

describe("HTTP server — concurrent requests (F1 concurrency fix)", () => {
  let vaultDir: string;
  let manager: VaultManager;
  let handle: HttpServerHandle;
  let baseUrl: string;

  beforeAll(async () => {
    vaultDir = makeTempVault(NOTES);
    const cfg = makeConfig(vaultDir);
    manager = new VaultManager(cfg);
    handle = await startHttp(manager, { port: 0, token: TOKEN });
    baseUrl = `http://127.0.0.1:${handle.port}/mcp`;
  }, 30_000);

  afterAll(async () => {
    await handle.close();
    manager.close();
    fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  it("two concurrent initialize+tools/list requests both succeed (no 500)", async () => {
    // Before fix: shared McpServer.connect() throws "Already connected to a transport"
    // on the second concurrent request → one of the two gets a 500.
    // After fix: each request gets a fresh server+transport pair → both succeed.
    const makeRequest = async (id: number) => {
      // Use a raw-fetch initialize sequence so we can fire them concurrently
      // without the SDK client serializing them.
      // The SDK's POST handler requires Accept: application/json, text/event-stream.
      const initRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${TOKEN}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: `concurrent-test-${id}`, version: "1.0" },
          },
        }),
      });
      return initRes.status;
    };

    // Fire two requests concurrently and wait for both.
    const [status1, status2] = await Promise.all([makeRequest(1), makeRequest(2)]);

    // Both must succeed (200), not 500
    expect(status1).toBe(200);
    expect(status2).toBe(200);
  });

  it("two concurrent tools/list requests both return 15 tools", async () => {
    // Use the MCP SDK to establish two independent client sessions concurrently.
    const makeClient = async () => {
      const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
        requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      });
      const client = new Client({ name: "concurrent-list-test", version: "1.0.0" });
      await client.connect(transport);
      const { tools } = await client.listTools();
      await client.close();
      return tools.length;
    };

    const [count1, count2] = await Promise.all([makeClient(), makeClient()]);
    expect(count1).toBe(15);
    expect(count2).toBe(15);
  });
});

// ---------------------------------------------------------------------------
// Suite — 127.0.0.1 bind assertion (NFR-4 / AC-8)
// ---------------------------------------------------------------------------

describe("HTTP server — 127.0.0.1 bind enforcement (NFR-4)", () => {
  let vaultDir: string;
  let manager: VaultManager;
  let handle: HttpServerHandle;

  beforeAll(async () => {
    vaultDir = makeTempVault(NOTES);
    const cfg = makeConfig(vaultDir);
    manager = new VaultManager(cfg);
    // Default (no host option) must bind to 127.0.0.1
    handle = await startHttp(manager, { port: 0, token: TOKEN });
  }, 30_000);

  afterAll(async () => {
    await handle.close();
    manager.close();
    fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  it("handle.address is '127.0.0.1' (F3: real bind address, not just port>0)", () => {
    // F3 fix: HttpServerHandle now exposes address from server.address().
    // A 0.0.0.0 bind would report '0.0.0.0' here — this assertion distinguishes.
    expect((handle as { address?: string }).address).toBe("127.0.0.1");
  });

  it("server is reachable on 127.0.0.1 with correct port", async () => {
    // A bare POST to 127.0.0.1 (no auth) returns 401, not connection refused
    const res = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    // 401 means server is up and auth guard fired — not unreachable
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Suite — IPv6 all-interfaces bind guard (F8)
// ---------------------------------------------------------------------------

describe("HTTP server — IPv6 all-interfaces bind guard (F8)", () => {
  let vaultDir: string;
  let manager: VaultManager;

  beforeAll(() => {
    vaultDir = makeTempVault(NOTES);
    const cfg = makeConfig(vaultDir);
    manager = new VaultManager(cfg);
  });

  afterAll(() => {
    manager.close();
    fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  it("startHttp rejects host '::' (IPv6 all-interfaces)", async () => {
    await expect(
      startHttp(manager, { port: 0, token: TOKEN, host: "::" })
    ).rejects.toThrow(/bind/i);
  });

  it("startHttp rejects host '0:0:0:0:0:0:0:0' (expanded IPv6 all-interfaces)", async () => {
    await expect(
      startHttp(manager, { port: 0, token: TOKEN, host: "0:0:0:0:0:0:0:0" })
    ).rejects.toThrow(/bind/i);
  });

  it("startHttp rejects host '::0' (another IPv6 all-interfaces form)", async () => {
    await expect(
      startHttp(manager, { port: 0, token: TOKEN, host: "::0" })
    ).rejects.toThrow(/bind/i);
  });
});

// ---------------------------------------------------------------------------
// Suite — createHttpApp factory (unit)
// ---------------------------------------------------------------------------

describe("createHttpApp — factory unit tests", () => {
  let vaultDir: string;
  let manager: VaultManager;

  beforeAll(() => {
    vaultDir = makeTempVault(NOTES);
    const cfg = makeConfig(vaultDir);
    manager = new VaultManager(cfg);
  });

  afterAll(() => {
    manager.close();
    fs.rmSync(vaultDir, { recursive: true, force: true });
  });

  it("returns an Express app (has listen method)", () => {
    const app = createHttpApp(manager, TOKEN);
    expect(typeof app.listen).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// Suite — main() with http.enabled=false throws
// ---------------------------------------------------------------------------

describe("main() — rejects when http.enabled=false", () => {
  it("throws when http.enabled is false in config", async () => {
    // Write a temp config with http.enabled = false
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-http-main-"));
    const vaultDir2 = path.join(tmpDir, "vault");
    fs.mkdirSync(vaultDir2, { recursive: true });
    fs.writeFileSync(path.join(vaultDir2, "note.md"), "# Note", "utf8");

    const cfgPath = path.join(tmpDir, "vaults.config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        vaults: [{ id: "v1", name: "Test", path: vaultDir2 }],
        watch: { usePolling: false },
        http: { enabled: false, port: 0 },
      }),
      "utf8"
    );

    try {
      const { main } = await import("../../src/bin/http.js");
      await expect(main({ configPath: cfgPath })).rejects.toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("throws when token is missing (even if enabled=true)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-http-notoken-"));
    const vaultDir3 = path.join(tmpDir, "vault");
    fs.mkdirSync(vaultDir3, { recursive: true });
    fs.writeFileSync(path.join(vaultDir3, "note.md"), "# Note", "utf8");

    const cfgPath = path.join(tmpDir, "vaults.config.json");
    // loadConfig itself throws when enabled=true and token is missing,
    // so main() propagates that error.
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        vaults: [{ id: "v1", name: "Test", path: vaultDir3 }],
        watch: { usePolling: false },
        http: { enabled: true, port: 0 },
        // no token
      }),
      "utf8"
    );

    try {
      const { main } = await import("../../src/bin/http.js");
      await expect(main({ configPath: cfgPath })).rejects.toThrow(/token/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
