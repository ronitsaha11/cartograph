/**
 * R-8 navigation: the Architecture view is listed and selectable, the
 * Explorer still opens on its existing default, and the Architecture code
 * stays inside its scope.
 */

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { DEFAULT_VIEW, navItems, showsFlatCanvas } from "./views";

const source = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8").replace(/\r\n/g, "\n");
const COUNTS = { nodes: 10, frontend: 1, api: 0, backend: 2, database: 1, directCalls: 3, gaps: 0, diagnostics: 0 };

describe("the navigation", () => {
  it("lists Architecture in Explore, after Whole system, with no count", () => {
    const items = navItems(COUNTS);
    const i = items.findIndex((x) => x.id === "architecture");
    expect(items[i]).toMatchObject({ label: "Architecture", group: "Explore", empty: false });
    expect(items[i]?.count).toBeUndefined();
    expect(items[i - 1]?.id).toBe("map");
  });

  it("keeps every existing view, in order", () => {
    expect(navItems(COUNTS).map((x) => x.id)).toEqual([
      "overview", "map", "architecture", "frontend", "api", "backend", "database", "dependencies", "trace", "blast", "unresolved", "diagnostics",
    ]);
    expect(navItems(COUNTS).find((x) => x.id === "api")?.empty).toBe(true);
  });

  it("does not change the view the Explorer opens on", () => {
    expect(DEFAULT_VIEW).toBe("overview");
    expect(source("./BrowserApp.tsx")).toContain("useState<View>(DEFAULT_VIEW)");
  });

  it("Architecture has its own renderer, not the flat canvas", () => {
    expect(showsFlatCanvas("architecture")).toBe(false);
    expect(showsFlatCanvas("map")).toBe(true);
    expect(showsFlatCanvas("overview")).toBe(false);
  });
});

describe("scope", () => {
  const dir = fileURLToPath(new URL("./architecture/", import.meta.url));
  const files = readdirSync(dir).filter((f) => /\.tsx?$/.test(f) && !f.includes(".test.") && f !== "testFixtures.ts");
  const code = (f: string) =>
    readFileSync(`${dir}${f}`, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("covers the view's modules", () => {
    expect(files.sort()).toEqual([
      "ArchitectureInspector.tsx",
      "ArchitecturePanels.tsx",
      "ArchitectureQuery.tsx",
      "ArchitectureSearch.tsx",
      "ArchitectureView.tsx",
      "controller.ts",
      "model.ts",
      "navigation.ts",
      "ownership.ts",
      "wording.ts",
    ]);
  });

  it("says nothing the payload cannot support: no application, service or deployable", () => {
    for (const f of files) {
      expect(code(f), f).not.toMatch(/\b(applications?|services?|deployables?)\b/i);
    }
  });

  it("uses the Rust test classes from the payload, never the TypeScript path rule", () => {
    for (const f of files) {
      expect(code(f), f).not.toMatch(/isTestPath/);
    }
  });

  it("the desktop (Tauri) app does not import the overview or the Architecture view", () => {
    const app = source("../App.tsx");
    expect(app).not.toMatch(/from "\.\/overview\//);
    expect(app).not.toMatch(/architecture/);
  });
});
