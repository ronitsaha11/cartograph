/**
 * Test D: the TypeScript overview types against the R-6 contract.
 *
 * Three independent checks:
 *
 * 1. **Real responses parse.** Every fixture in `__fixtures__/` is what
 *    `cartograph-serve` answered (written by
 *    `experiment/browser-explorer/verify/overview_fixture.py`), and each one
 *    passes `parseOverviewTree` / `parseCutResult` unchanged.
 * 2. **Field lists match Rust.** The field names of every wire object are
 *    read from the serialiser's source (`crates/cartograph-desktop/src/overview.rs`,
 *    with its `serde` renames applied) and compared with the parser's. A field
 *    added, removed or renamed on either side fails here.
 * 3. **Anything else is refused.** A missing field, an extra field, a renamed
 *    field, a wrong enum value, a non-finite number or an inconsistent tree is
 *    a `ContractError`, never a silently accepted payload.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ApiError } from "../browser/api";
import { checkTarget, cutTarget } from "./client";
import { ContractError, WIRE_OBJECTS, parseCutResult, parseOverviewTree } from "./contract";
import { CLASS_KEYS, EDGE_KINDS } from "./types";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), "utf8"));

const CUTS = ["start", "mixed", "siblings", "files", "all"].flatMap((name) =>
  ["include", "exclude"].map((tests) => `cut-${name}-${tests}.json`),
);

const clone = <T>(value: T): T => structuredClone(value);

describe("real cartograph-serve responses", () => {
  it("parse as the tree contract", () => {
    const tree = parseOverviewTree(fixture("tree.json"));
    expect(tree.schema).toBe("cartograph.overview/1");
    expect(tree.groups.length).toBe(23);
    expect(tree.nodes.length).toBe(15);
  });

  it.each(CUTS)("%s parses as the cut contract", (name) => {
    const cut = parseCutResult(fixture(name));
    expect(cut.tests).toBe(name.endsWith("-exclude.json") ? "exclude" : "include");
  });

  it("is shape-equal after parsing: nothing is defaulted, dropped or added", () => {
    for (const name of ["tree.json", ...CUTS]) {
      const raw = fixture(name);
      const parsed = name === "tree.json" ? parseOverviewTree(clone(raw)) : parseCutResult(clone(raw));
      expect(parsed).toStrictEqual(raw);
    }
  });
});

// ── The Rust side ──────────────────────────────────────────────────────

// Line endings depend on the checkout (`core.autocrlf`), not on the source.
const rust = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../crates/${path}`, import.meta.url)), "utf8").replace(/\r\n/g, "\n");
const RUST = rust("cartograph-desktop/src/overview.rs");
const LAYOUT = rust("cartograph-graph/src/layout/overview.rs");
// R-8: a members row flattens the evidence record, which lives here.
const EVIDENCE = rust("cartograph-desktop/src/evidence.rs");

/** Where each wire struct is declared; everything else is in `overview.rs`. */
const SOURCE: Readonly<Record<string, string>> = { Region: LAYOUT, EvidenceRecord: EVIDENCE, Location: EVIDENCE };
const sourceOf = (name: string): string => SOURCE[name] ?? RUST;

const camel = (snake: string) => snake.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
const kebab = (snake: string) => snake.replace(/_/g, "-");

/**
 * The JSON field names of `struct name` in `source`, as serde writes them:
 * `rename_all` on the struct, `rename` on a field, `skip`ped fields left
 * out, and a `flatten`ed field replaced by its own struct's fields (R-8:
 * `MemberRow` flattens `EvidenceRecord`). Doc comments and other attributes
 * are ignored.
 */
function rustFields(source: string, name: string): string[] {
  const start = source.search(new RegExp(`\\bstruct ${name}\\b(<[^>]*>)?\\s*\\{`));
  if (start < 0) {
    throw new Error(`struct ${name} not found`);
  }
  const before = source.slice(Math.max(0, start - 400), start);
  const attributes = before.slice(before.lastIndexOf("\n\n") + 1);
  const renameAll = /rename_all\s*=\s*"([A-Za-z-]+)"/.exec(attributes)?.[1];
  const body = source.slice(source.indexOf("{", start) + 1, source.indexOf("\n}", start));
  const fields: string[] = [];
  let rename: string | null = null;
  let skip = false;
  let flatten = false;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("///") || line.startsWith("//") || line === "") continue;
    if (line.startsWith("#[")) {
      const r = /rename\s*=\s*"([^"]+)"/.exec(line);
      if (r?.[1] !== undefined && !line.includes("rename_all")) rename = r[1];
      if (/serde\(\s*skip\s*[,)]/.test(line)) skip = true;
      if (/serde\(\s*flatten\s*[,)]/.test(line)) flatten = true;
      continue;
    }
    const m = /^(?:pub(?:\([^)]*\))?\s+)?([a-z_][a-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)?/.exec(line);
    if (m?.[1] !== undefined) {
      const field = m[1];
      if (flatten && m[2] !== undefined) {
        fields.push(...rustFields(sourceOf(m[2]), m[2]));
      } else if (!skip) {
        fields.push(
          rename ?? (renameAll === "camelCase" ? camel(field) : renameAll === "kebab-case" ? kebab(field) : field),
        );
      }
      rename = null;
      skip = false;
      flatten = false;
    }
  }
  return fields;
}

describe("the TypeScript contract is Rust's", () => {
  const sorted = (xs: readonly string[]) => [...xs].sort();

  it.each(Object.keys(WIRE_OBJECTS).filter((name) => name !== "Region"))(
    "%s has exactly the serialiser's fields",
    (name) => {
      const check = WIRE_OBJECTS[name];
      expect(check).toBeDefined();
      expect(sorted(check?.fields ?? [])).toEqual(sorted(rustFields(sourceOf(name), name)));
    },
  );

  it("Region has exactly R-5's fields", () => {
    expect(sorted(WIRE_OBJECTS.Region?.fields ?? [])).toEqual(sorted(rustFields(LAYOUT, "Region")));
  });

  it("the endpoint enum is tagged by type, with a group id or a symbol id", () => {
    const at = RUST.indexOf("pub enum Endpoint {");
    expect(at).toBeGreaterThan(0);
    const attributes = RUST.slice(RUST.lastIndexOf("#[serde", at), at);
    expect(attributes).toContain('#[serde(tag = "type", rename_all = "camelCase")]');
    const body = RUST.slice(at, RUST.indexOf("\n}", at))
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join(" ")
      .replace(/\s+/g, " ");
    expect(body).toBe("pub enum Endpoint { Group { id: String, }, Symbol { id: NodeId, },");
  });

  it("the group kinds and initial-cut steps are the serialiser's strings", () => {
    for (const kind of ["repository", "project", "folder", "file", "unlocated"]) {
      expect(RUST).toContain(`=> "${kind}"`);
    }
    for (const step of ["full", "over-budget", "structural", "fallback"]) {
      expect(RUST).toContain(`=> "${step}"`);
    }
  });

  it("the class matrix keys and edge kinds are the ones on the wire", () => {
    const cut = parseCutResult(fixture("cut-mixed-include.json"));
    for (const a of cut.aggregates) {
      expect(Object.keys(a.classes)).toEqual([...CLASS_KEYS]);
      expect(EDGE_KINDS).toContain(a.kind);
    }
  });
});

// ── Refusals ───────────────────────────────────────────────────────────

describe("a payload that is not the contract is refused", () => {
  const tree = () => clone(fixture("tree.json")) as Record<string, unknown> & {
    groups: Record<string, unknown>[];
    nodes: Record<string, unknown>[];
  };
  const cut = () => clone(fixture("cut-mixed-include.json")) as Record<string, unknown> & {
    aggregates: Record<string, unknown>[];
    elements: Record<string, unknown>[];
  };

  const refuses = (run: () => unknown, path: string) => {
    let error: unknown = null;
    try {
      run();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ContractError);
    expect((error as ContractError).path).toBe(path);
  };

  it("a missing field", () => {
    const t = tree();
    delete t.extent;
    refuses(() => parseOverviewTree(t), "$.extent");
  });

  it("an extra field", () => {
    const c = cut();
    (c.aggregates[0] as Record<string, unknown>).strength = 1;
    refuses(() => parseCutResult(c), "$.aggregates[0].strength");
  });

  it("a renamed field (snake_case for camelCase)", () => {
    const c = cut();
    const a = c.aggregates[0] as Record<string, unknown>;
    a.test_involved = a.testInvolved;
    delete a.testInvolved;
    refuses(() => parseCutResult(c), "$.aggregates[0].testInvolved");
  });

  it("an unknown enum value", () => {
    const t = tree();
    (t.groups[1] as Record<string, unknown>).kind = "application";
    refuses(() => parseOverviewTree(t), "$.groups[1].kind");
  });

  it("a non-finite or non-numeric coordinate", () => {
    const t = tree();
    (t.nodes[0] as Record<string, unknown>).x = "1.5";
    refuses(() => parseOverviewTree(t), "$.nodes[0].x");
    const u = tree();
    ((u.groups[0] as { region: Record<string, unknown> }).region).r = Number.NaN;
    refuses(() => parseOverviewTree(u), "$.groups[0].region.r");
  });

  it("a null where the contract omits", () => {
    const t = tree();
    (t.groups[0] as Record<string, unknown>).basis = null;
    refuses(() => parseOverviewTree(t), "$.groups[0].basis");
  });

  it("a symbol endpoint with a string id", () => {
    const c = cut();
    c.elements.push({ type: "symbol", id: "7" });
    refuses(() => parseCutResult(c), `$.elements[${c.elements.length - 1}].id`);
  });

  it("an endpoint of an unknown type", () => {
    const c = cut();
    c.elements.push({ type: "cluster", id: 1 });
    refuses(() => parseCutResult(c), `$.elements[${c.elements.length - 1}].type`);
  });

  it("a group index that is not its position", () => {
    const t = tree();
    (t.groups[2] as Record<string, unknown>).index = 9;
    refuses(() => parseOverviewTree(t), "$.groups[2].index");
  });

  it("a node in a group the tree does not have", () => {
    const t = tree();
    (t.nodes[0] as Record<string, unknown>).group = "/nowhere";
    refuses(() => parseOverviewTree(t), "$.nodes[0].group");
  });

  it("a relationship marked direct whose end is a group (R7)", () => {
    const c = cut();
    const index = c.aggregates.findIndex((a) => a.direct === false);
    (c.aggregates[index] as Record<string, unknown>).direct = true;
    refuses(() => parseCutResult(c), `$.aggregates[${index}].direct`);
  });

  it("a different schema version", () => {
    const t = tree();
    t.schema = "cartograph.overview/2";
    refuses(() => parseOverviewTree(t), "$.schema");
  });
});

describe("R6-D10: the request target is checked before sending, never trimmed", () => {
  it("writes the target exactly as the server reads it", () => {
    expect(cutTarget(3, { expanded: [2, 10, 11] }, "exclude")).toBe(
      "/api/overview/cut?analysis=3&expanded=2,10,11&tests=exclude",
    );
    expect(cutTarget(3, { expandAll: true }, "include")).toBe(
      "/api/overview/cut?analysis=3&expandAll=true&tests=include",
    );
  });

  it("accepts a target of exactly the limit and refuses one byte more", () => {
    const target = cutTarget(1, { expanded: [1, 2, 3] }, "include");
    const bytes = new TextEncoder().encode(target).length;
    expect(() => checkTarget(target, bytes)).not.toThrow();
    let error: unknown = null;
    try {
      checkTarget(target, bytes - 1);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).kind).toBe("selection-too-long");
    expect((error as ApiError).status).toBe(400);
  });

  it("a large selection is refused whole, not cut short", () => {
    const expanded = Array.from({ length: 3000 }, (_, i) => i + 10_000);
    const target = cutTarget(1, { expanded }, "include");
    expect(() => checkTarget(target, 12_288)).toThrow(ApiError);
    // The selection itself is untouched.
    expect(expanded.length).toBe(3000);
  });
});
