import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, DEFAULT_VAULT } from "../../src/core/config.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmpDir: string;
let configPath: string;

function writeConfig(data: unknown): void {
  writeFileSync(configPath, JSON.stringify(data), "utf8");
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  tmpDir = join(tmpdir(), `obsidian-mcp-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
  configPath = join(tmpDir, "vaults.config.json");

  // Remove env overrides that could leak between tests
  delete process.env["OBSIDIAN_MCP_CONFIG"];
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  delete process.env["OBSIDIAN_MCP_CONFIG"];
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("loadConfig", () => {
  it("loads a valid config and applies defaults", () => {
    writeConfig({
      vaults: [{ id: "main", name: "Main", path: "/some/vault" }],
    });

    const cfg = loadConfig({ configPath });

    expect(cfg.vaults).toHaveLength(1);
    expect(cfg.vaults[0]).toEqual({ id: "main", name: "Main", path: "/some/vault" });
    // defaults
    expect(cfg.watch.usePolling).toBe(false);
    expect(cfg.http.enabled).toBe(false);
    expect(cfg.http.port).toBe(0);
    expect(cfg.http.token).toBeUndefined();
  });

  it("respects explicit watch and http fields when provided", () => {
    writeConfig({
      vaults: [{ id: "v1", name: "V1", path: "/vaults/v1" }],
      watch: { usePolling: true },
      http: { enabled: true, port: 3333, token: "secret" },
    });

    const cfg = loadConfig({ configPath });

    expect(cfg.watch.usePolling).toBe(true);
    expect(cfg.http.enabled).toBe(true);
    expect(cfg.http.port).toBe(3333);
    expect(cfg.http.token).toBe("secret");
  });

  it("throws a clear error for a missing config file", () => {
    const missingPath = join(tmpDir, "does-not-exist.json");

    expect(() => loadConfig({ configPath: missingPath })).toThrow(
      /config file not found/i
    );
  });

  it("throws listing zod issues when schema is invalid (missing path)", () => {
    writeConfig({
      vaults: [{ id: "v1", name: "V1" }], // 'path' is missing
    });

    expect(() => loadConfig({ configPath })).toThrow(/path/i);
  });

  it("throws when vaults array is empty", () => {
    writeConfig({ vaults: [] });

    expect(() => loadConfig({ configPath })).toThrow(/vaults/i);
  });

  it("throws a clear error when vault path is relative (not absolute) — F3", () => {
    writeConfig({
      vaults: [{ id: "v1", name: "V1", path: "relative/path/to/vault" }],
    });

    expect(() => loadConfig({ configPath })).toThrow(/vault path must be absolute/i);
  });

  it("throws a clear error for malformed JSON config file — F12", () => {
    // Write invalid JSON directly (not via writeConfig which serializes properly)
    writeFileSync(configPath, "{ this is not valid json }", "utf8");

    expect(() => loadConfig({ configPath })).toThrow(/failed to parse config/i);
  });

  it("resolves configPath from env OBSIDIAN_MCP_CONFIG", () => {
    writeConfig({
      vaults: [{ id: "env-vault", name: "Env Vault", path: "/env/vault" }],
    });
    process.env["OBSIDIAN_MCP_CONFIG"] = configPath;

    // No opts.configPath — should pick up the env var
    const cfg = loadConfig();

    expect(cfg.vaults[0]!.id).toBe("env-vault");
  });

  it("opts.configPath takes precedence over env OBSIDIAN_MCP_CONFIG", () => {
    // Write a second (different) config to another path
    const altPath = join(tmpDir, "alt.config.json");
    writeFileSync(
      altPath,
      JSON.stringify({ vaults: [{ id: "alt", name: "Alt", path: "/alt" }] }),
      "utf8"
    );

    writeConfig({
      vaults: [{ id: "explicit", name: "Explicit", path: "/explicit" }],
    });
    process.env["OBSIDIAN_MCP_CONFIG"] = altPath;

    const cfg = loadConfig({ configPath });

    expect(cfg.vaults[0]!.id).toBe("explicit");
  });

  it('resolves token "env:VAR_NAME" from process.env', () => {
    process.env["MY_MCP_TOKEN"] = "super-secret-token";

    writeConfig({
      vaults: [{ id: "v1", name: "V1", path: "/v" }],
      http: { enabled: true, port: 8080, token: "env:MY_MCP_TOKEN" },
    });

    const cfg = loadConfig({ configPath });

    expect(cfg.http.token).toBe("super-secret-token");

    delete process.env["MY_MCP_TOKEN"];
  });

  it('leaves token as-is when it is a plain string (no "env:" prefix)', () => {
    writeConfig({
      vaults: [{ id: "v1", name: "V1", path: "/v" }],
      http: { enabled: true, port: 8080, token: "plain-token" },
    });

    const cfg = loadConfig({ configPath });

    expect(cfg.http.token).toBe("plain-token");
  });

  it('throws when http.enabled=true and "env:MISSING_VAR" references an unset env var (NFR-4)', () => {
    delete process.env["MISSING_MCP_VAR"];

    writeConfig({
      vaults: [{ id: "v1", name: "V1", path: "/v" }],
      http: { enabled: true, port: 8080, token: "env:MISSING_MCP_VAR" },
    });

    // HTTP enabled without a resolved token is unsafe — must throw clearly.
    expect(() => loadConfig({ configPath })).toThrow(/http\.enabled.*token|token.*http\.enabled/i);
  });

  it("allows missing token when http.enabled=false (token is not required)", () => {
    delete process.env["MISSING_MCP_VAR"];

    writeConfig({
      vaults: [{ id: "v1", name: "V1", path: "/v" }],
      http: { enabled: false, port: 0, token: "env:MISSING_MCP_VAR" },
    });

    // HTTP disabled — missing token is fine, no throw expected.
    const cfg = loadConfig({ configPath });
    expect(cfg.http.token).toBeUndefined();
  });

  it("throws when http.enabled=true and no token field at all (NFR-4)", () => {
    writeConfig({
      vaults: [{ id: "v1", name: "V1", path: "/v" }],
      http: { enabled: true, port: 8080 },
    });

    expect(() => loadConfig({ configPath })).toThrow(/http\.enabled.*token|token.*http\.enabled/i);
  });
});

describe("DEFAULT_VAULT", () => {
  it("returns the first vault in the config", () => {
    writeConfig({
      vaults: [
        { id: "first", name: "First", path: "/first" },
        { id: "second", name: "Second", path: "/second" },
      ],
    });

    const cfg = loadConfig({ configPath });
    const def = DEFAULT_VAULT(cfg);

    expect(def.id).toBe("first");
  });
});
