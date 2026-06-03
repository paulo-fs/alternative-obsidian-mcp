import { describe, it, expect } from "vitest";
import { VERSION } from "../src/version.js";

describe("version", () => {
  it("exports a non-empty version string", () => {
    expect(typeof VERSION).toBe("string");
    expect(VERSION.length).toBeGreaterThan(0);
  });

  it("matches semver pattern", () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
