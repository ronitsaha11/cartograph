/**
 * The Architecture Overview's wire types (R-7, R-8; ADR-0025, proposed).
 *
 * These mirror what `cartograph-serve` sends for `GET /api/overview`,
 * `GET /api/overview/cut` and (R-8) `GET /api/overview/members`. The Rust side is `crates/cartograph-desktop/src/overview.rs`
 * (`OverviewTree`, `GroupView`, `NodeView`, `CutResult`, `AggregateEdge`, ...),
 * documented in `experiment/api-contract.md`.
 *
 * Nothing here is computed. `contract.ts` checks a parsed payload against
 * exactly these shapes and refuses anything else, so a field added, removed or
 * renamed on the Rust side fails a test rather than being read as `undefined`.
 */

import type { AnalysisId, EdgeKind, EvidenceRecord } from "../session";

/** `{ total, test, nonTest, unknown }`: one count, split by path-test class. */
export interface SplitCounts {
  total: number;
  test: number;
  nonTest: number;
  unknown: number;
}

/** A file's, node's or endpoint's path-test class (`path-test/1`). */
export type PathClass = "test" | "non-test" | "unknown";

/** The five group kinds. A project is never called an application. */
export type GroupKind = "repository" | "project" | "folder" | "file" | "unlocated";

/** A circle in overview coordinates, verbatim from R-5. */
export interface Region {
  x: number;
  y: number;
  r: number;
}

/** Request-matching decisions under a group, by status. `other` only when non-zero. */
export interface Requests {
  exact: SplitCounts;
  strong: SplitCounts;
  ambiguous: SplitCounts;
  "no-match": SplitCounts;
  unsupported: SplitCounts;
  other?: SplitCounts;
}

export interface Coverage {
  filesRead: SplitCounts;
  filesFailed: SplitCounts;
  filesWithParts: SplitCounts;
  filesWithDiagnostics: SplitCounts;
}

export interface Languages {
  ts: number;
  py: number;
  other: number;
}

export interface GroupCounts {
  parts: SplitCounts;
  coverage: Coverage;
  residual: { filesRead: SplitCounts };
  languages: Languages;
  requests: Requests;
  diagnostics: SplitCounts;
  childGroups: number;
  revealed: number;
}

/** Why a project is a project: the manifest rule and the files that matched. */
export interface ProjectBasis {
  rule: string;
  files: string[];
  nested: boolean;
}

export interface OverviewGroup {
  /** `/` for the repository, `/path` otherwise, `<kind>` when unlocated. */
  id: string;
  /** Equal to the group's position in `groups`. */
  index: number;
  parent: string | null;
  depth: number;
  kind: GroupKind;
  path: string;
  label: string;
  /** Projects only. */
  basis?: ProjectBasis;
  /** Folders that exist only because two branches hold projects. */
  structural?: boolean;
  /** The repository only. */
  rootManifests?: string[];
  /** File groups only. */
  test?: PathClass;
  region: Region;
  counts: GroupCounts;
}

/** One symbol, placed inside its leaf group. `id` is the analysis `NodeId`. */
export interface OverviewNode {
  id: number;
  group: string;
  test: PathClass;
  x: number;
  y: number;
}

export type InitialCutStep = "full" | "over-budget" | "structural" | "fallback";

export interface InitialCut {
  expanded: number[];
  budget: number;
  childThreshold: number;
  floor: number;
  overBudget: boolean;
  elements: number;
  step: InitialCutStep;
}

export interface OverviewLimits {
  maxCutElements: number;
  startSetCeiling: number;
  maxMembersPage: number;
  maxCutRelationships: number;
  maxRequestTarget: number;
  maxTreeBytes: number;
}

/** `GET /api/overview`. */
export interface OverviewTree {
  schema: "cartograph.overview/1";
  analysis: AnalysisId;
  rules: { boundary: string; tests: string };
  calibrated: boolean;
  coverage: Coverage;
  repositoryOnly: { ormAmbiguous: number };
  groups: OverviewGroup[];
  nodes: OverviewNode[];
  /** `[file path, group id]` pairs. */
  fileGroup: [string, string][];
  initialCut: InitialCut;
  limits: OverviewLimits;
  extent: number;
}

/** One end of a relationship: a group or a symbol. */
export type Endpoint = { type: "group"; id: string } | { type: "symbol"; id: number };

/** The nine source>target class cells, keyed as the wire spells them. */
export const CLASS_KEYS = [
  "test>test",
  "test>non-test",
  "test>unknown",
  "non-test>test",
  "non-test>non-test",
  "non-test>unknown",
  "unknown>test",
  "unknown>non-test",
  "unknown>unknown",
] as const;
export type ClassKey = (typeof CLASS_KEYS)[number];
export type ClassMatrix = Record<ClassKey, number>;

/** One bucket of the confidence histogram. Never averaged. */
export interface ConfidenceCount {
  provenance: string;
  value: number;
  deterministic: boolean;
  count: number;
}

/** One drawable relationship of a cut: a direct edge or an aggregate. */
export interface AggregateEdge {
  /** `kind|from|to`, stable across filter changes. */
  id: string;
  kind: EdgeKind;
  from: Endpoint;
  to: Endpoint;
  count: number;
  hidden: number;
  testInvolved: number;
  classes: ClassMatrix;
  hiddenClasses: ClassMatrix;
  distinctSources: number;
  distinctTargets: number;
  distinctPairs: number;
  confidence: ConfidenceCount[];
  /** True only when both ends are symbols. */
  direct: boolean;
}

/** A key whose every member was removed by the test filter. Never drawn. */
export interface HiddenRelationship {
  id: string;
  kind: EdgeKind;
  from: Endpoint;
  to: Endpoint;
  hidden: number;
  hiddenClasses: ClassMatrix;
  reason: "test-filter";
}

export interface InternalEntry {
  element: Endpoint;
  kind: EdgeKind;
  count: number;
  hidden: number;
  testInvolved: number;
  classes: ClassMatrix;
  hiddenClasses: ClassMatrix;
}

export interface KindTotals {
  kind: EdgeKind;
  total: number;
  testInvolved: number;
  excluded: number;
  aggregated: number;
  internal: number;
}

/** What an expanded group holds beyond its children (C1–C4). */
export interface ContextSummary {
  group: string;
  filesRead: SplitCounts;
  filesFailed: SplitCounts;
  filesWithParts: SplitCounts;
  filesWithDiagnostics: SplitCounts;
  languages: Languages;
  requests: Requests;
  diagnostics: SplitCounts;
}

export type TestFilter = "include" | "exclude";

/** `GET /api/overview/cut`. */
export interface CutResult {
  analysis: AnalysisId;
  expanded: number[];
  expandAll: boolean;
  tests: TestFilter;
  elements: Endpoint[];
  contexts: ContextSummary[];
  aggregates: AggregateEdge[];
  hiddenRelationships: HiddenRelationship[];
  summary: { perKind: KindTotals[]; internal: InternalEntry[] };
}

/** The relationship kinds, as `cartograph_core::EdgeKind` serialises them. */
export const EDGE_KINDS: readonly EdgeKind[] = [
  "import",
  "call",
  "inherits",
  "implements",
  "references",
  "http-call",
  "orm-access",
  "queries",
];

/** What a members page is about: one aggregate's kind and ends. */
export interface MembersKey {
  kind: EdgeKind;
  from: Endpoint;
  to: Endpoint;
}

/**
 * One relationship behind an aggregate: the edge's evidence record, exactly
 * as `GET /api/evidence` returns it (Rust flattens `EvidenceRecord` into the
 * row), plus the path-test class of each end.
 */
export interface MemberRow extends EvidenceRecord {
  sourceTest: PathClass;
  targetTest: PathClass;
}

/** `GET /api/overview/members`: one page of one aggregate's relationships. */
export interface MembersPage {
  analysis: AnalysisId;
  key: MembersKey;
  tests: TestFilter;
  /** Every matching relationship, across all pages, under `tests`. */
  total: number;
  offset: number;
  limit: number;
  rows: MemberRow[];
}
