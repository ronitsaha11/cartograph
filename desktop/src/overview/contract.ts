/**
 * Checks overview payloads against the R-6 contract before anything draws them.
 *
 * `JSON.parse(text) as OverviewTree` would accept any shape: a renamed field
 * would arrive as `undefined`, and a group would be drawn at `NaN`, which Sigma
 * does not report but answers by blanking the canvas. So every object here
 * must have exactly the contract's keys, every number must be finite, and
 * every enum must be one of its values. Anything else is refused with the path
 * of the first difference. Nothing is defaulted, coerced or dropped.
 *
 * The schemas below are the TypeScript half of the contract pin. The Rust half
 * is the serialiser in `crates/cartograph-desktop/src/overview.rs`. The tests
 * parse real `cartograph-serve` responses through these schemas
 * (`overview.contract.test.ts`), so the two halves are compared rather than
 * assumed to match.
 */

import { CLASS_KEYS, EDGE_KINDS, type CutResult, type MembersPage, type OverviewTree } from "./types";

/** The node kinds, as `cartograph_core::NodeKind` serialises them (`session.ts`). */
const NODE_KINDS = [
  "repository",
  "package",
  "directory",
  "file",
  "module",
  "class",
  "function",
  "method",
  "variable",
  "route",
  "table",
  "column",
  "external-service",
  "env-var",
] as const;

/** A payload that is not the R-6 shape. `path` names the first difference. */
export class ContractError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.path = path;
  }
}

type Check = (value: unknown, path: string) => void;

/** An object check that also states its fields, so tests can compare them with Rust's. */
export interface ObjectCheck extends Check {
  readonly fields: readonly string[];
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "number" && !Number.isFinite(value) ? String(value) : typeof value;
}

const num: Check = (value, path) => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ContractError(path, `expected a finite number, got ${describe(value)}`);
  }
};

const count: Check = (value, path) => {
  num(value, path);
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new ContractError(path, `expected a non-negative integer, got ${String(value)}`);
  }
};

const str: Check = (value, path) => {
  if (typeof value !== "string") {
    throw new ContractError(path, `expected a string, got ${describe(value)}`);
  }
};

const bool: Check = (value, path) => {
  if (typeof value !== "boolean") {
    throw new ContractError(path, `expected a boolean, got ${describe(value)}`);
  }
};

function oneOf(values: readonly string[]): Check {
  return (value, path) => {
    if (typeof value !== "string" || !values.includes(value)) {
      throw new ContractError(path, `expected one of ${values.join(", ")}, got ${JSON.stringify(value)}`);
    }
  };
}

function literal(expected: string): Check {
  return oneOf([expected]);
}

function nullable(check: Check): Check {
  return (value, path) => {
    if (value !== null) check(value, path);
  };
}

function array(check: Check): Check {
  return (value, path) => {
    if (!Array.isArray(value)) {
      throw new ContractError(path, `expected an array, got ${describe(value)}`);
    }
    value.forEach((item, i) => check(item, `${path}[${i}]`));
  };
}

function tuple(...checks: Check[]): Check {
  return (value, path) => {
    if (!Array.isArray(value) || value.length !== checks.length) {
      throw new ContractError(path, `expected a ${checks.length}-tuple, got ${describe(value)}`);
    }
    checks.forEach((check, i) => check(value[i], `${path}[${i}]`));
  };
}

/**
 * An object with exactly these keys. Keys in `optional` may be absent (Rust's
 * `skip_serializing_if`), never `null`. Any other key is a contract difference.
 */
function object(required: Record<string, Check>, optional: Record<string, Check> = {}): ObjectCheck {
  const check: Check = (value, path) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new ContractError(path, `expected an object, got ${describe(value)}`);
    }
    const record = value as Record<string, unknown>;
    for (const [key, check] of Object.entries(required)) {
      if (!(key in record)) {
        throw new ContractError(`${path}.${key}`, "missing");
      }
      check(record[key], `${path}.${key}`);
    }
    for (const [key, check] of Object.entries(optional)) {
      if (key in record) check(record[key], `${path}.${key}`);
    }
    for (const key of Object.keys(record)) {
      if (!(key in required) && !(key in optional)) {
        throw new ContractError(`${path}.${key}`, "not in the R-6 contract");
      }
    }
  };
  return Object.assign(check, { fields: [...Object.keys(required), ...Object.keys(optional)] });
}

const pathClass = oneOf(["test", "non-test", "unknown"]);
const edgeKind = oneOf(EDGE_KINDS);
const split = object({ total: count, test: count, nonTest: count, unknown: count });
const coverage = object({
  filesRead: split,
  filesFailed: split,
  filesWithParts: split,
  filesWithDiagnostics: split,
});
const languages = object({ ts: count, py: count, other: count });
const requests = object(
  { exact: split, strong: split, ambiguous: split, "no-match": split, unsupported: split },
  { other: split },
);
const classMatrix = object(Object.fromEntries(CLASS_KEYS.map((key) => [key, count])));
const endpoint: Check = (value, path) => {
  const type = (value as { type?: unknown } | null)?.type;
  if (type === "group") {
    object({ type: literal("group"), id: str })(value, path);
  } else if (type === "symbol") {
    object({ type: literal("symbol"), id: count })(value, path);
  } else {
    throw new ContractError(`${path}.type`, `expected "group" or "symbol", got ${JSON.stringify(type)}`);
  }
};

const region = object({ x: num, y: num, r: num });
const residual = object({ filesRead: split });
const counts = object({
  parts: split,
  coverage,
  residual,
  languages,
  requests,
  diagnostics: split,
  childGroups: count,
  revealed: count,
});
const basis = object({ rule: str, files: array(str), nested: bool });
const group = object(
  {
    id: str,
    index: count,
    parent: nullable(str),
    depth: count,
    kind: oneOf(["repository", "project", "folder", "file", "unlocated"]),
    path: str,
    label: str,
    region,
    counts,
  },
  {
    basis,
    structural: bool,
    rootManifests: array(str),
    test: pathClass,
  },
);

const node = object({ id: count, group: str, test: pathClass, x: num, y: num });
const initialCut = object({
  expanded: array(count),
  budget: count,
  childThreshold: count,
  floor: count,
  overBudget: bool,
  elements: count,
  step: oneOf(["full", "over-budget", "structural", "fallback"]),
});
const limits = object({
  maxCutElements: count,
  startSetCeiling: count,
  maxMembersPage: count,
  maxCutRelationships: count,
  maxRequestTarget: count,
  maxTreeBytes: count,
});
const rules = object({ boundary: str, tests: str });
const repositoryOnly = object({ ormAmbiguous: count });
const treeSchema = object({
  schema: literal("cartograph.overview/1"),
  analysis: count,
  rules,
  calibrated: bool,
  coverage,
  repositoryOnly,
  groups: array(group),
  nodes: array(node),
  fileGroup: array(tuple(str, str)),
  initialCut,
  limits,
  extent: num,
});

const context = object({
  group: str,
  filesRead: split,
  filesFailed: split,
  filesWithParts: split,
  filesWithDiagnostics: split,
  languages,
  requests,
  diagnostics: split,
});
const confidence = object({ provenance: str, value: num, deterministic: bool, count });
const aggregate = object({
  id: str,
  kind: edgeKind,
  from: endpoint,
  to: endpoint,
  count,
  hidden: count,
  testInvolved: count,
  classes: classMatrix,
  hiddenClasses: classMatrix,
  distinctSources: count,
  distinctTargets: count,
  distinctPairs: count,
  confidence: array(confidence),
  direct: bool,
});
const hiddenRelationship = object({
  id: str,
  kind: edgeKind,
  from: endpoint,
  to: endpoint,
  hidden: count,
  hiddenClasses: classMatrix,
  reason: literal("test-filter"),
});
const kindTotals = object({
  kind: edgeKind,
  total: count,
  testInvolved: count,
  excluded: count,
  aggregated: count,
  internal: count,
});
const internalEntry = object({
  element: endpoint,
  kind: edgeKind,
  count,
  hidden: count,
  testInvolved: count,
  classes: classMatrix,
  hiddenClasses: classMatrix,
});
const cutSummary = object({ perKind: array(kindTotals), internal: array(internalEntry) });

// ── Members (R-8) ───────────────────────────────────────────────────────

const testFilter = oneOf(["include", "exclude"]);
const aggregateKey = object({ kind: edgeKind, from: endpoint, to: endpoint });
const evidenceEnd = object({ id: count, label: str, kind: oneOf(NODE_KINDS) });
const evidenceLocation = object({ file: str, line: count, column: nullable(count) });
/** `EvidenceRecord` (`crates/cartograph-desktop/src/evidence.rs`), flattened into each row. */
const EVIDENCE_FIELDS: Record<string, Check> = {
  analysis: count,
  edge: count,
  kind: edgeKind,
  source: evidenceEnd,
  target: evidenceEnd,
  confidence: num,
  calibrated: bool,
  provenance: str,
  deterministic: bool,
  evidence: str,
  location: evidenceLocation,
};
const evidenceRecord = object(EVIDENCE_FIELDS);
const memberRow = object({ ...EVIDENCE_FIELDS, sourceTest: pathClass, targetTest: pathClass });
const membersSchema = object({
  analysis: count,
  key: aggregateKey,
  tests: testFilter,
  total: count,
  offset: count,
  limit: count,
  rows: array(memberRow),
});
const cutSchema = object({
  analysis: count,
  expanded: array(count),
  expandAll: bool,
  tests: oneOf(["include", "exclude"]),
  elements: array(endpoint),
  contexts: array(context),
  aggregates: array(aggregate),
  hiddenRelationships: array(hiddenRelationship),
  summary: cutSummary,
});

/**
 * Each wire object, by the name of the Rust type that serialises it, so the
 * contract test can compare field lists with
 * `crates/cartograph-desktop/src/overview.rs`.
 */
export const WIRE_OBJECTS: Readonly<Record<string, ObjectCheck>> = {
  OverviewTree: treeSchema,
  GroupView: group,
  NodeView: node,
  CountsWire: counts,
  CoverageWire: coverage,
  ResidualWire: residual,
  BasisWire: basis,
  RulesWire: rules,
  RepositoryOnlyWire: repositoryOnly,
  InitialCutWire: initialCut,
  LimitsWire: limits,
  Region: region,
  SplitCounts: split,
  Languages: languages,
  Requests: requests,
  CutResult: cutSchema,
  ContextSummary: context,
  ConfidenceCount: confidence,
  AggregateEdge: aggregate,
  HiddenRelationship: hiddenRelationship,
  KindTotals: kindTotals,
  InternalEntry: internalEntry,
  CutSummary: cutSummary,
  MembersPage: membersSchema,
  AggregateKey: aggregateKey,
  MemberRow: memberRow,
  EvidenceRecord: evidenceRecord,
  Location: evidenceLocation,
};

/**
 * Cross-field rules the shapes alone cannot express. They are contract
 * statements, not repairs: a violation is refused, never fixed up.
 */
function checkTreeConsistency(tree: OverviewTree): void {
  const ids = new Set<string>();
  tree.groups.forEach((g, i) => {
    if (g.index !== i) {
      throw new ContractError(`$.groups[${i}].index`, `expected ${i}, got ${g.index}`);
    }
    if (ids.has(g.id)) {
      throw new ContractError(`$.groups[${i}].id`, `duplicate group id ${g.id}`);
    }
    if (g.parent !== null && !ids.has(g.parent)) {
      throw new ContractError(`$.groups[${i}].parent`, `parent ${g.parent} does not precede it`);
    }
    if (g.region.r <= 0) {
      throw new ContractError(`$.groups[${i}].region.r`, `expected a positive radius, got ${g.region.r}`);
    }
    ids.add(g.id);
  });
  const seen = new Set<number>();
  tree.nodes.forEach((n, i) => {
    if (!ids.has(n.group)) {
      throw new ContractError(`$.nodes[${i}].group`, `unknown group ${n.group}`);
    }
    if (seen.has(n.id)) {
      throw new ContractError(`$.nodes[${i}].id`, `duplicate node id ${n.id}`);
    }
    seen.add(n.id);
  });
}

function checkCutConsistency(cut: CutResult): void {
  cut.aggregates.forEach((a, i) => {
    const bothSymbols = a.from.type === "symbol" && a.to.type === "symbol";
    if (a.direct !== bothSymbols) {
      throw new ContractError(
        `$.aggregates[${i}].direct`,
        `direct must be true exactly when both ends are symbols (R7)`,
      );
    }
  });
}

/** Parses `GET /api/overview`. Throws `ContractError` on any difference. */
export function parseOverviewTree(value: unknown): OverviewTree {
  treeSchema(value, "$");
  const tree = value as OverviewTree;
  checkTreeConsistency(tree);
  return tree;
}

/** Parses `GET /api/overview/cut`. Throws `ContractError` on any difference. */
export function parseCutResult(value: unknown): CutResult {
  cutSchema(value, "$");
  const cut = value as CutResult;
  checkCutConsistency(cut);
  return cut;
}

function sameEndpoint(a: { type: string; id: unknown }, b: { type: string; id: unknown }): boolean {
  return a.type === b.type && a.id === b.id;
}

/**
 * Checks a page against the contract's paging rule: pages of `limit` from
 * `offset` tile `total` exactly once, so a page holds `min(limit, total -
 * offset)` rows, and every row belongs to the page's analysis and kind.
 */
function checkMembersConsistency(page: MembersPage): void {
  if (page.offset > page.total) {
    throw new ContractError("$.offset", `offset ${page.offset} is beyond the ${page.total} members`);
  }
  const expected = Math.min(page.limit, page.total - page.offset);
  if (page.rows.length !== expected) {
    throw new ContractError("$.rows", `expected ${expected} rows for offset ${page.offset} of ${page.total}, got ${page.rows.length}`);
  }
  page.rows.forEach((row, i) => {
    if (row.analysis !== page.analysis) {
      throw new ContractError(`$.rows[${i}].analysis`, `expected ${page.analysis}, got ${row.analysis}`);
    }
    if (row.kind !== page.key.kind) {
      throw new ContractError(`$.rows[${i}].kind`, `expected ${page.key.kind}, got ${row.kind}`);
    }
  });
}

/**
 * Parses `GET /api/overview/members`. Throws `ContractError` on any
 * difference. When `expected` is given, the page must echo that key and
 * filter: a page for any other aggregate is refused, never shown.
 */
export function parseMembersPage(
  value: unknown,
  expected?: {
    key: { kind: string; from: { type: string; id: unknown }; to: { type: string; id: unknown } };
    tests: string;
    offset?: number;
    limit?: number;
  },
): MembersPage {
  membersSchema(value, "$");
  const page = value as MembersPage;
  checkMembersConsistency(page);
  if (expected !== undefined) {
    if (page.key.kind !== expected.key.kind || !sameEndpoint(page.key.from, expected.key.from) || !sameEndpoint(page.key.to, expected.key.to)) {
      throw new ContractError("$.key", "the page is for a different aggregate than the one asked for");
    }
    if (page.tests !== expected.tests) {
      throw new ContractError("$.tests", `expected ${expected.tests}, got ${page.tests}`);
    }
    if (expected.offset !== undefined && page.offset !== expected.offset) {
      throw new ContractError("$.offset", `expected ${expected.offset}, got ${page.offset}`);
    }
    if (expected.limit !== undefined && page.limit !== expected.limit) {
      throw new ContractError("$.limit", `expected ${expected.limit}, got ${page.limit}`);
    }
  }
  return page;
}
