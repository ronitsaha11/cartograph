/**
 * R-8: the members route's contract and the client's encoding, on real
 * `cartograph-serve` answers (`__fixtures__/members-mixed-*.json`,
 * `evidence-mixed.json`, `errors.json`, written by `overview_fixture.py`).
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../browser/api";
import type { EvidenceRecord } from "../session";
import { checkTarget, cutTarget, endParam, groupsThatFit, membersTarget, OverviewClient, OverviewError } from "./client";
import { ContractError, parseCutResult, parseMembersPage, parseOverviewTree } from "./contract";
import type { MembersPage, TestFilter } from "./types";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), "utf8"));

const TREE = parseOverviewTree(fixture("tree.json"));
const PAGES = (tests: TestFilter) => fixture(`members-mixed-${tests}.json`) as Record<string, unknown>;
const EVIDENCE = fixture("evidence-mixed.json") as Record<string, EvidenceRecord>;
const ERRORS = fixture("errors.json") as Record<string, { status: number; retryAfter: string | null; body: Record<string, unknown> }>;

describe("real members pages", () => {
  for (const tests of ["include", "exclude"] as const) {
    it(`every ${tests} page parses unchanged`, () => {
      for (const raw of Object.values(PAGES(tests))) {
        expect(parseMembersPage(structuredClone(raw))).toStrictEqual(raw);
      }
    });

    it(`the client encodes each page's request exactly as it was sent (${tests})`, () => {
      for (const [target, raw] of Object.entries(PAGES(tests))) {
        const page = raw as MembersPage;
        expect(membersTarget(TREE, page.key, page.tests, page.offset, page.limit)).toBe(target);
      }
    });

    it(`pages tile each aggregate: totals agree with the cut's counts, every member once (${tests})`, () => {
      const cut = parseCutResult(fixture(`cut-mixed-${tests}.json`));
      const pages = Object.values(PAGES(tests)) as MembersPage[];
      for (const aggregate of cut.aggregates) {
        const mine = pages
          .filter((p) => p.key.kind === aggregate.kind && JSON.stringify(p.key.from) === JSON.stringify(aggregate.from) && JSON.stringify(p.key.to) === JSON.stringify(aggregate.to))
          .sort((a, b) => a.offset - b.offset);
        expect(mine.length).toBeGreaterThan(0);
        for (const p of mine) expect(p.total).toBe(aggregate.count);
        const edges = mine.flatMap((p) => p.rows.map((r) => r.edge));
        expect(edges.length).toBe(aggregate.count);
        expect(new Set(edges).size).toBe(edges.length);
        // The page at offset == total is the empty last page.
        expect(mine[mine.length - 1]?.offset).toBe(aggregate.count);
        expect(mine[mine.length - 1]?.rows).toEqual([]);
      }
    });
  }

  it("each row is that edge's evidence record, field for field, plus the two path classes", () => {
    let checked = 0;
    for (const tests of ["include", "exclude"] as const) {
      for (const raw of Object.values(PAGES(tests))) {
        for (const row of (raw as MembersPage).rows) {
          const { sourceTest, targetTest, ...record } = row;
          expect(record).toStrictEqual(EVIDENCE[String(row.edge)]);
          expect(["test", "non-test", "unknown"]).toContain(sourceTest);
          expect(["test", "non-test", "unknown"]).toContain(targetTest);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(10);
  });
});

describe("anything else is refused", () => {
  const one = (): MembersPage => {
    const page = Object.values(PAGES("include")).find((p) => (p as MembersPage).rows.length === 1);
    return structuredClone(page) as MembersPage;
  };

  it("an extra or missing field", () => {
    expect(() => parseMembersPage({ ...one(), extra: 1 })).toThrow(ContractError);
    const missing = one() as Partial<MembersPage>;
    delete missing.total;
    expect(() => parseMembersPage(missing)).toThrow(ContractError);
    const row = one();
    delete (row.rows[0] as Partial<(typeof row.rows)[0]>).sourceTest;
    expect(() => parseMembersPage(row)).toThrow(ContractError);
  });

  it("a page whose rows do not fit its offset and total", () => {
    expect(() => parseMembersPage({ ...one(), total: 5, offset: 0, limit: 1, rows: [] })).toThrow(/expected 1 rows/);
    expect(() => parseMembersPage({ ...one(), total: 1, offset: 2, rows: [] })).toThrow(/beyond/);
  });

  it("a row of another kind or analysis", () => {
    const page = one();
    (page.rows[0] as { kind: string }).kind = page.key.kind === "call" ? "import" : "call";
    expect(() => parseMembersPage(page)).toThrow(ContractError);
    const other = one();
    (other.rows[0] as { analysis: number }).analysis = other.analysis + 1;
    expect(() => parseMembersPage(other)).toThrow(ContractError);
  });

  it("a page for another aggregate or filter than the one asked for", () => {
    const page = one();
    expect(() => parseMembersPage(page, { key: { ...page.key, kind: "queries" }, tests: page.tests })).toThrow(/different aggregate/);
    expect(() => parseMembersPage(page, { key: page.key, tests: page.tests === "include" ? "exclude" : "include" })).toThrow(ContractError);
    expect(parseMembersPage(page, { key: page.key, tests: page.tests })).toBe(page);
    expect(() => parseMembersPage(page, { key: page.key, tests: page.tests, offset: page.offset + 1 })).toThrow(/offset/);
    expect(() => parseMembersPage(page, { key: page.key, tests: page.tests, offset: page.offset, limit: page.limit + 1 })).toThrow(/limit/);
  });
});

describe("request targets", () => {
  it("ends are g<index> for a group and n<node id> for a symbol", () => {
    expect(endParam(TREE, { type: "group", id: "/web/shop" })).toBe("g17");
    expect(endParam(TREE, { type: "group", id: "<table>" })).toBe("g22");
    expect(endParam(TREE, { type: "symbol", id: 5 })).toBe("n5");
    expect(() => endParam(TREE, { type: "group", id: "/nowhere" })).toThrow(OverviewError);
  });

  it("the number of groups that fit is the contract's formula, and a list one longer is refused before sending", () => {
    const fit = groupsThatFit(TREE.analysis, "exclude", TREE.limits.maxRequestTarget, 4);
    const fixed = new TextEncoder().encode(cutTarget(TREE.analysis, { expanded: [] }, "exclude")).length;
    expect(fit).toBe(Math.floor((TREE.limits.maxRequestTarget - fixed + 1) / 5));
    const fits = Array.from({ length: fit }, () => 1000);
    expect(() => checkTarget(cutTarget(TREE.analysis, { expanded: fits }, "exclude"), TREE.limits.maxRequestTarget)).not.toThrow();
    const over = [...fits, 1000];
    let error: unknown = null;
    try {
      checkTarget(cutTarget(TREE.analysis, { expanded: over }, "exclude"), TREE.limits.maxRequestTarget);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(OverviewError);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as OverviewError).kind).toBe("selection-too-long");
    expect((error as OverviewError).detail.targetLimit?.maxTargetBytes).toBe(TREE.limits.maxRequestTarget);
  });

  it("the server refuses the same over-long list with the same kind", () => {
    expect(ERRORS.selectionTooLong?.status).toBe(400);
    expect(ERRORS.selectionTooLong?.body.kind).toBe("selection-too-long");
  });
});

describe("the client keeps the server's refusal", () => {
  afterEach(() => vi.unstubAllGlobals());

  const respond = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(body), { status, headers })),
    );

  it.each(Object.entries(ERRORS))("%s: status, kind, message, hint and structured field", async (_name, error) => {
    respond(error.status, error.body);
    const client = new OverviewClient("t");
    const failure = await client.tree(TREE.analysis).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(OverviewError);
    const e = failure as OverviewError;
    expect(e.status).toBe(error.status);
    expect(e.kind).toBe(error.body.kind);
    expect(e.message).toBe(error.body.message);
    expect(e.hint).toBe(error.body.hint);
    if (error.body.targetLimit !== undefined) expect(e.detail.targetLimit).toEqual(error.body.targetLimit);
  });

  it("busy keeps its reason and Retry-After", async () => {
    respond(503, { kind: "busy", message: "The server is busy.", reason: "queue-full" }, { "Retry-After": "1" });
    const e = (await new OverviewClient("t").tree(1).catch((x: unknown) => x)) as OverviewError;
    expect(e.kind).toBe("busy");
    expect(e.detail.reason).toBe("queue-full");
    expect(e.retryAfter).toBe(1);
  });

  it("sends no credentials, the session header, and the exact target", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(Object.values(PAGES("include"))[0]), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const page = Object.values(PAGES("include"))[0] as MembersPage;
    await new OverviewClient("tok", "http://127.0.0.1:1").members(TREE, page.key, page.tests, page.offset, page.limit);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`http://127.0.0.1:1${membersTarget(TREE, page.key, page.tests, page.offset, page.limit)}`);
    expect(init.credentials).toBe("omit");
    expect((init.headers as Record<string, string>)["X-Cartograph-Session"]).toBe("tok");
  });

  it("a cancelled request rejects with the abort, not as unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: RequestInit) => {
      if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
      return new Response("{}", { status: 200 });
    }));
    const abort = new AbortController();
    abort.abort();
    const e = await new OverviewClient("t").tree(1, { signal: abort.signal }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DOMException);
  });
});
