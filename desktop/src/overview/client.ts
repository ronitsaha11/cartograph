/**
 * Fetches the overview tree, cuts and members pages from `cartograph-serve`
 * (R-6 routes).
 *
 * The browser's other routes live in `browser/api.ts`; this module adds the
 * three overview routes without changing that client. It reuses its error
 * type and its session token, and like it, it computes nothing: a response is
 * parsed against the contract (`contract.ts`) and returned.
 *
 * R6-D10: a selection is checked against the server's request-target limit
 * **before** it is sent, by the exact encoded length of the request target,
 * and is never trimmed to fit. An over-long selection is refused here with the
 * same kind the server would use, `selection-too-long`.
 *
 * R-8: an overview refusal keeps its structured field (`cutLimit`,
 * `relationshipLimit`, `treeLimit`, `targetLimit`, or a `busy` reason) and the
 * server's `Retry-After`, so the Explorer can say exactly what was refused and
 * when to try again. Requests can be cancelled, so a superseded cut does not
 * keep a connection open.
 */

import { ApiError } from "../browser/api";
import { parseCutResult, parseMembersPage, parseOverviewTree } from "./contract";
import type { CutResult, Endpoint, MembersPage, OverviewTree, TestFilter } from "./types";

/** What to show: groups to expand (by tree index), or everything. */
export type CutSelection = { expanded: readonly number[] } | { expandAll: true };

/** The structured fields an overview refusal can carry (api-contract.md, Errors). */
export interface OverviewErrorDetail {
  cutLimit?: { requestedElements: number; maxElements: number; form: string };
  relationshipLimit?: { relationshipsAtLeast: number; maxRelationships: number; form: string };
  treeLimit?: { bytesAtLeast: number; maxBytes: number; groups: number; nodes: number };
  targetLimit?: { targetBytes: number; maxTargetBytes: number; expandedGroups?: number };
  /** `busy` only: `queue-full` or `wait-expired`. */
  reason?: string;
}

/**
 * A refusal from an overview route: the server's kind, message and hint, its
 * structured field, and `Retry-After` in seconds when the server sent one.
 */
export class OverviewError extends ApiError {
  readonly detail: OverviewErrorDetail;
  readonly retryAfter: number | undefined;

  constructor(status: number, kind: string, message: string, hint?: string, detail: OverviewErrorDetail = {}, retryAfter?: number) {
    super(status, kind, message, hint);
    this.detail = detail;
    this.retryAfter = retryAfter;
  }
}

/** The request target of a cut, exactly as it is sent. */
export function cutTarget(analysis: number, selection: CutSelection, tests: TestFilter): string {
  const which =
    "expandAll" in selection
      ? "expandAll=true"
      : `expanded=${selection.expanded.map((i) => String(i)).join(",")}`;
  return `/api/overview/cut?analysis=${analysis}&${which}&tests=${tests}`;
}

/**
 * The number of `digits`-digit groups an `expanded` list can hold within the
 * server's limit (api-contract.md, client rule 3):
 * `floor((maxRequestTarget − fixed + 1) / (digits + 1))`, where `fixed` is the
 * target's length without the list.
 */
export function groupsThatFit(analysis: number, tests: TestFilter, maxRequestTarget: number, digits: number): number {
  const fixed = new TextEncoder().encode(cutTarget(analysis, { expanded: [] }, tests)).length;
  return Math.max(0, Math.floor((maxRequestTarget - fixed + 1) / (digits + 1)));
}

/**
 * Refuses a request target longer than the server accepts. The length is in
 * bytes of the encoded target, which is what the server measures.
 */
export function checkTarget(target: string, maxRequestTarget: number): void {
  const bytes = new TextEncoder().encode(target).length;
  if (bytes > maxRequestTarget) {
    throw new OverviewError(
      400,
      "selection-too-long",
      `This selection needs a ${bytes.toLocaleString("en-US")}-byte request; the server accepts at most ${maxRequestTarget.toLocaleString("en-US")}. Collapse some groups first.`,
      undefined,
      { targetLimit: { targetBytes: bytes, maxTargetBytes: maxRequestTarget } },
    );
  }
}

/** Tree indices by group id, built once per tree. */
const INDICES = new WeakMap<OverviewTree, Map<string, number>>();

/**
 * A members-route end: `g<group index>` for a group, `n<node id>` for a
 * symbol. Throws when the group is not in `tree`; nothing is guessed.
 */
export function endParam(tree: OverviewTree, end: Endpoint): string {
  if (end.type === "symbol") {
    return `n${end.id}`;
  }
  let indices = INDICES.get(tree);
  if (indices === undefined) {
    indices = new Map(tree.groups.map((g) => [g.id, g.index]));
    INDICES.set(tree, indices);
  }
  const index = indices.get(end.id);
  if (index === undefined) {
    throw new OverviewError(404, "unknownGroup", `Group ${end.id} is not part of this overview.`);
  }
  return `g${index}`;
}

/** The request target of a members page, exactly as it is sent. */
export function membersTarget(
  tree: OverviewTree,
  key: { kind: string; from: Endpoint; to: Endpoint },
  tests: TestFilter,
  offset: number,
  limit: number,
): string {
  return (
    `/api/overview/members?analysis=${tree.analysis}&kind=${encodeURIComponent(key.kind)}` +
    `&from=${endParam(tree, key.from)}&to=${endParam(tree, key.to)}&tests=${tests}&offset=${offset}&limit=${limit}`
  );
}

const DETAIL_FIELDS = ["cutLimit", "relationshipLimit", "treeLimit", "targetLimit", "reason"] as const;

/** `Retry-After` as whole seconds, when it is a plain number. */
function retryAfterOf(response: Response): number | undefined {
  const raw = response.headers.get("Retry-After");
  if (raw === null || !/^\d+$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

export interface RequestOptions {
  signal?: AbortSignal;
}

/** A client for the three overview routes, bound to one session token. */
export class OverviewClient {
  private readonly token: string;
  private readonly base: string;

  /** `base` is empty in the page (same origin); tests and scripts pass the server's origin. */
  constructor(token: string, base = "") {
    this.token = token;
    this.base = base;
  }

  private async get(path: string, options: RequestOptions = {}): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(this.base + path, {
        method: "GET",
        headers: { "X-Cartograph-Session": this.token },
        credentials: "omit",
        cache: "no-store",
        signal: options.signal,
      });
    } catch (error) {
      if (options.signal?.aborted === true) throw error;
      throw new OverviewError(0, "unreachable", "The Cartograph server is not reachable.");
    }
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      throw new OverviewError(response.status, "bad-response", "The server sent something unreadable.");
    }
    if (!response.ok) {
      const error = (body ?? {}) as Record<string, unknown>;
      const detail: OverviewErrorDetail = {};
      for (const field of DETAIL_FIELDS) {
        if (error[field] !== undefined) (detail as Record<string, unknown>)[field] = error[field];
      }
      throw new OverviewError(
        response.status,
        typeof error.kind === "string" ? error.kind : "error",
        typeof error.message === "string" ? error.message : `The server answered ${response.status}.`,
        typeof error.hint === "string" ? error.hint : undefined,
        detail,
        retryAfterOf(response),
      );
    }
    return body;
  }

  /** `GET /api/overview`, checked against the contract. */
  async tree(analysis: number, options: RequestOptions = {}): Promise<OverviewTree> {
    return parseOverviewTree(await this.get(`/api/overview?analysis=${analysis}`, options));
  }

  /** `GET /api/overview/cut`, pre-checked against the request-target limit. */
  async cut(tree: OverviewTree, selection: CutSelection, tests: TestFilter, options: RequestOptions = {}): Promise<CutResult> {
    const target = cutTarget(tree.analysis, selection, tests);
    checkTarget(target, tree.limits.maxRequestTarget);
    return parseCutResult(await this.get(target, options));
  }

  /**
   * `GET /api/overview/members`: one page of one aggregate's relationships,
   * pre-checked against the request-target limit, and refused unless the
   * server's page echoes the key, filter, offset and limit asked for.
   */
  async members(
    tree: OverviewTree,
    key: { kind: string; from: Endpoint; to: Endpoint },
    tests: TestFilter,
    offset: number,
    limit: number,
    options: RequestOptions = {},
  ): Promise<MembersPage> {
    const target = membersTarget(tree, key, tests, offset, limit);
    checkTarget(target, tree.limits.maxRequestTarget);
    return parseMembersPage(await this.get(target, options), { key, tests, offset, limit });
  }
}
