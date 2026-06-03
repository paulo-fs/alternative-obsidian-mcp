import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface VaultConfig {
  id: string;
  name: string;
  path: string;
}

export interface AppConfig {
  vaults: VaultConfig[];
  watch: { usePolling: boolean };
  http: { enabled: boolean; port: number; token?: string };
}

// ---------------------------------------------------------------------------
// Zod schema (raw shape — token indirection resolved after parse)
// ---------------------------------------------------------------------------

const VaultSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1).refine(isAbsolute, { message: "vault path must be absolute" }),
});

const ConfigSchema = z.object({
  vaults: z.array(VaultSchema).min(1, "vaults must not be empty"),
  watch: z
    .object({ usePolling: z.boolean() })
    .optional()
    .default({ usePolling: false }),
  http: z
    .object({
      enabled: z.boolean(),
      port: z.number().int().min(0).max(65535),
      token: z.string().optional(),
    })
    .optional()
    .default({ enabled: false, port: 0 }),
});

// ---------------------------------------------------------------------------
// Token indirection: "env:VAR_NAME" → process.env["VAR_NAME"]
// ---------------------------------------------------------------------------

function resolveToken(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (raw.startsWith("env:")) {
    const varName = raw.slice(4);
    return process.env[varName]; // undefined when var is not set
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Config path resolution: opts > env > default
// ---------------------------------------------------------------------------

function resolveConfigPath(opts?: { configPath?: string }): string {
  if (opts?.configPath) return opts.configPath;
  if (process.env["OBSIDIAN_MCP_CONFIG"]) return process.env["OBSIDIAN_MCP_CONFIG"];
  return join(homedir(), ".config", "obsidian-mcp", "vaults.config.json");
}

// ---------------------------------------------------------------------------
// loadConfig
// ---------------------------------------------------------------------------

export function loadConfig(opts?: { configPath?: string }): AppConfig {
  const filePath = resolveConfigPath(opts);

  if (!existsSync(filePath)) {
    throw new Error(`Config file not found: ${filePath}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse config file at ${filePath}: ${String(err)}`);
  }

  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid config schema — ${issues}`);
  }

  const parsed = result.data;

  const resolvedToken = resolveToken(parsed.http.token);

  // NFR-4: HTTP enabled without a resolved token is unsafe — fail loudly.
  if (parsed.http.enabled && !resolvedToken) {
    throw new Error(
      "http.enabled is true but no auth token is configured (or env var is unset). " +
      "Set http.token to a value or to \"env:YOUR_VAR\" with the variable populated."
    );
  }

  return {
    vaults: parsed.vaults,
    watch: parsed.watch,
    http: {
      ...parsed.http,
      token: resolvedToken,
    },
  };
}

// ---------------------------------------------------------------------------
// DEFAULT_VAULT — returns the first registered vault
// ---------------------------------------------------------------------------

export const DEFAULT_VAULT = (cfg: AppConfig): VaultConfig => cfg.vaults[0]!;
