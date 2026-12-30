# ADR-0025: Aggregate Architecture Overview, with authoritative grouping, relationship aggregation and a hierarchical layout

> **Publication note.** This ADR was drafted outside the repository between
> 2026-12-04 and 2026-12-09 and moved here on 2026-12-23, when it was accepted.
> The technical content is the draft's, unchanged. What changed on publication
> is listed in the acceptance record. Three things to know when reading it:
>
> - **It is Cartograph's ADR-0025.** The `ADR-0025` file under
>   `agentos/artifacts/decisions/` belongs to the separate AgentOS namespace
>   and is unrelated. ADR-0022 stays reserved by the application-identity draft
>   (ADR-0023, line 6).
> - **"Proposed" in the dated notes and tables below is history.** Those
>   entries say what was true on their dates. The Status line and the
>   acceptance record are current.
> - **The design record is not published here.** The `product-audit/` files
>   and the `R-…` reports named below are the project's working papers, kept
>   outside this repository. "13.1 §x" cites one of them.

**Status:** Accepted · 2026-12-23 · Accepted by the project owner · drafted 2026-12-04, revised 2026-12-08 (R-3.3) and 2026-12-09

## Acceptance record

- **Decision.** The project owner accepted this ADR on 2026-12-23.
- **What is accepted.** The architecture of §§2–13: the group tree and its
  boundary rules, crate ownership, aggregate relationships and their
  conservation invariants, single evidence and calibration sources, the
  separate hierarchical layout, the separation from the flat scene, and the
  request limits and refusals. Accepting the one document also settles D9 (one
  ADR, not two).
- **What acceptance does not do.**
  - It does not certify an implementation. Every implementation remains subject
    to the invariants, tests and validation this ADR requires, including the
    R-10 gate.
  - It does not accept [ADR-0024](ADR-0024-browser-client-on-loopback.md),
    whose status is its own.
  - It does not fix K and N. K = 12 and N = 30 stay **provisional** (D4), and
    the Report stays the browser's default view.
  - It does not start R-11 (Tauri parity).
- **Not backdated.** The R-6 engine and API reached `main` on 2026-12-14
  through pull request #157, before this acceptance. That is recorded in
  [the governance record](../governance/PR-157-merge-governance-record.md).
- **Changed on publication:** the draft banner, the Status line, this record,
  the dated status addenda after "What is implemented" and in §16, and the last
  sentence of the document. Nothing in §§1–15 was edited.

**Revision of 2026-12-08 (R-3.3).** This revision aligns the draft with 13.1 as amended through R-3.2, and with the owner's approvals. Recorded approvals:
- **D2, D3 and D11:** reported in the R-1 and R-3 briefs.
- **Reported in the R-3.3 brief:**
  - G2(b) structural folders (policy B2);
  - expanded-group context summaries;
  - initial-cut rules A (never hide top-level groups) and C (never auto-expand a folder with no mapped code);
  - no synthetic overflow groups.

Approving decisions does **not** accept this ADR: it stays Proposed. K and N stay provisional until R-10.

**Update of 2026-12-08 (Task 13.4).** The owner approved **D8**: one authoritative calibration value in `cartograph-core` (§8, §16). D1 and D9 remain Proposed. The ADR remains Proposed.

**Update of 2026-12-08 (R-4).** The R-4 brief reports the owner's approval of **D1**: `path-test/1` exactly, through the pipeline's existing classifier; test-involved relationships excluded by default and includable explicitly; hidden counts always visible; `unknown` preserved; test-involved means either endpoint is `test` (§16). R-4 implements D1 and D8 in the engine, uncommitted. D9 remains Proposed. The ADR remains Proposed.

**Update of 2026-12-09 (R-6 planning).** The R-6 brief reports the owner's approval of the **element-cap policy**: the R-5 report's option 2 combined with option 3. The exact collapse-all start-set cut is exempt from `MAX_CUT_ELEMENTS`, but must stay at or below a separate absolute ceiling. Every other cut respects the configured cap. A floor above the ceiling is refused with a typed `repositoryTooWide` carrying the floor and the ceiling. Response size is measured separately, and a response-size guard is added only if measurements show the cap does not bound it. **The ceiling's value, `MAX_CUT_ELEMENTS`'s value and any guard are not approved**; R-6's recommendations are in `R-6-api-design.md` §12. Approving this policy does not accept this ADR. The ADR remains Proposed.

**Relations:**
- Implements [ADR-0001](ADR-0001-rust-core-is-the-product.md) (the core is the product) and RULE 002 (clients hold no analysis).
- Sits beside these ADRs and amends none of them:
  - [ADR-0015](ADR-0015-layout-contract.md) (flat layout contract);
  - [ADR-0017](ADR-0017-render-scene.md) (render scene);
  - [ADR-0020](ADR-0020-mcp-boundary-and-authorization.md) §A (the aggregated map is analysis in a library layer).
- Depends on [ADR-0024](ADR-0024-browser-client-on-loopback.md) (browser server, Proposed) for its first delivery surface.
- Defers to ADR-0022 (application identity, reserved, unmerged, unread) for anything called an "application".

**Design record:**
- `product-audit/13-aggregate-architecture-overview-design.md`: Task 13, the measurements.
- `product-audit/13.1-architecture-overview-design-review.md`: Task 13.1, 13.2, R-0 and the R-3.2 amendment (§14). It is authoritative where it differs from Task 13. §-references below of the form "13.1 §x" point there.
- The implementation reports: `R-1-engine-discovery-report.md`, `R-3-overview-tree-report.md`, `R-3.1-group-hierarchy-review.md` and `R-3.2-structural-hierarchy-amendment.md`.

> **What is implemented, and what is not.**
> - **Implemented [I]** in the engine worktree (`feat/aggregate-overview-engine`, uncommitted, unmerged), by slices R-1 to R-3.2:
>   - the facts (manifest paths and the read-file list);
>   - `path-test/1` in Rust;
>   - the group tree of §3–§4, with G2(b) structural folders;
>   - the session's retained `OverviewIndex`, behind an opt-in.
>
>   None of it is serialised; no payload, route or client uses it yet.
> - **Proposed [P]:** everything from R-4 on. That covers cuts, aggregation, context summaries (§6), the initial cut (§6), the overview layout (§9), routes, the renderer and the clients.
> - **Nothing has been visually validated.** Every figure is from single measurement runs on README, AutoGPT (`601093d`), Plane (`18caf80`) and Airflow (`9b43d6abc0`). Since R-1 they are taken from the engine's own discovery and tree. Plane `apps/admin` is settled: the engine reads 95 files there, nothing names any of them, and it is a hollow project.
>
> **Addendum, 2026-12-23.** The box above describes 2026-12-08. Since then R-1 to R-6 reached `main` (pull request #157), and R-7 to R-10.2 were built as browser front-end work. §16 has the current status of each slice.

## 1. Context and problem

The Explorer's map is a flat scene:
- every node at the coordinates `layout::layout` gives it;
- clustered by parent directory (ADR-0015 §1);
- every edge drawn individually.

On real monorepos that does not answer "what is this system?":

- **Too many marks** [M, Task 13 §1.2]. AutoGPT has 508 edges, Plane 2,575 and Airflow 3,429. Airflow has 319 leaf clusters.
- **Directories are not the units people reason in.** Plane is five `apps/*` and twelve `packages/*` projects, not a few hundred parent directories. Fourteen `packages/*` folders hold a manifest, but two hold no read file, so they are not projects (§3).
- **Most relationships involve test paths** [M, 13.1 T2]:
  - AutoGPT: 464 of 508;
  - Plane: 1,115 of 2,575;
  - Airflow: 2,191 of 3,429.

  Today the browser's "hide test code" is a TypeScript path regex (`desktop/src/browser/model.ts:246`), labelled as presentation (ADR-0024 §B). It does not conserve counts.
- **The scene cannot nest.** Flat-layout coordinates scatter a directory's descendants (Task 13 L1). ADR-0015's contract and ADR-0017's pinned key set are accepted and must not change for this.
- **The evidence exists only on `Edge`** (`cartograph-core/src/edge.rs:71-82`). The session keeps only `{ id, graph }` (`cartograph-desktop/src/evidence.rs:140-143`), and the rest of `Analysis` is dropped after the report (`session.rs:144-167`). Group-level facts therefore cannot be computed later from what the session holds.
- **ADR-0020 §A** already decided that an aggregated map is **analysis**, and that it belongs in a library layer. It left the data model undesigned.

## 2. Decision and motivation

Cartograph adds an **Aggregate Architecture Overview**: a second, hierarchical view of one analysis, computed entirely in Rust.

1. A **group tree** of the repository (repository → project and folder groups → named files → symbols), with exact counts and coverage. Every group is one of three things:
   - a folder or file of the repository, chosen by the rules of §3;
   - the repository root;
   - an unlocated-kind group such as `<table>`, for nodes with no location.

   No synthetic group is ever created: no fold, no overflow element, no invented parent.
2. **Aggregate relationships** between whatever groups and symbols are displayed. Each one is counted per edge kind, conserved per kind, and classified by test path. Its evidence is read from the same `Edge` values `/api/evidence` reads.
3. A **separate hierarchical layout** in which every group is a region that contains its children, so expanding a group moves nothing else.

The flat scene, `layout::layout`, the desktop map and every Task 12 view keep their current behaviour and payloads.

**Motivation.**
- **One authoritative model.** The model is defined once, in the engine, so the browser, Tauri, MCP and the TUI cannot disagree about what a group contains or how many relationships it has (RULE 002, ADR-0001).
- **Nesting without touching the flat map.** A separate layout gives containment, which ADR-0015's flat layout cannot, without amending ADR-0015 or ADR-0017.

## 3. Project boundary semantics

The tree classifies every folder it shows (13.1 §1.2). Each class is a fact, not an inference.

| Class | Definition | Group `kind` |
|---|---|---|
| Repository root | The analysed folder. Its own manifests are recorded as `rootManifests` and create no group | `repository` |
| Project root | A folder below the root, reached by discovery's walk, holding `package.json` or `pyproject.toml`, with ≥ 1 read source file under it. The rule is named **`manifest-path/1`** | `project` |
| Nested project | A project root with a project-root ancestor below the repository root | `project`, `nested: true` |
| Ordinary folder | Any other folder **either** with a named file under it (G2(a)), **or** where at least two distinct immediate sub-folders each contain, at any depth, a project group (G2(b)). "Named" is G1: a node's location, a request's client file, a route candidate's file or a diagnostic's file. A folder that exists by G2(b) alone is a **structural folder**: a branch point of two or more project-bearing sub-folders with no named file beneath it (Airflow `shared/`). It is a case of this class, not a sixth class | `folder`; `structural: true` for a structural folder |
| Application root | **Reserved, not emitted.** Nothing Cartograph reads establishes that a folder is independently runnable or deployable | (`application`, reserved) |

**Rules.**
- **A manifest never implies an application, a service or a deployable.** The UI says "Project folder · has package.json" and explains: "Cartograph does not know whether it is built or deployed on its own." The words "application", "service" and "deployable" are never used.
- **The basis travels in the payload,** never in client wording: `basis: { rule: "manifest-path/1", files: […] }`.
- **`setup.py`, `setup.cfg` and `manage.py` are not markers.** They produced false roots in the measured data (13.1 §1.1), and adding one is `manifest-path/2`.
- **Manifest contents are never parsed.** A template `package.json` is still a project root; this is an accepted limitation.
- **No project roots → the plain folder tree,** chain-merged. This fallback is always correct.
- **Empty projects show hollow** (a project with read files but nothing named), as approved under D11. Whether a given folder qualifies is decided by the engine's discovery list, never by an external walk. A manifest folder with no read file under it is not a group.

**Hierarchy rules [I]** (13.1 §2.1, G1–G8; implemented in R-3 and R-3.2):
- **Projects are explicit.** Every project is its own group, with its `basis`. Structural folders, chain merges and the initial cut never absorb, rename or hide one.
- **Nested projects** are their own groups, marked `nested: true`, under the deepest group above them.
- **Structural folders (G2(b)) follow three rules:**
  - Several projects down one sub-folder are **one** branch.
  - One project-bearing sub-folder creates **no** folder; that project's label carries the path instead (`clients/python`).
  - Only projects that exist count, so a manifest-only folder is never a branch.

  A structural folder has at least two child groups, so it never chain-merges into a child. It is never an ordinary folder's only child.
- **Chain merge (G3).** An ordinary folder whose only child group is an ordinary folder merges into it. The result keeps the deepest path and reads `a/b/c`.
  - Merging never crosses a project root. A project is never merged into its child, and a folder whose only child is a project stays.
  - Merge decisions read the unmerged tree, so the result does not depend on order.
- **Residual files (G5).** A read file with nothing named counts in `residual.filesRead` of its deepest group ancestor, structural folders included.
- **Identity (G6).** Ids come from paths and kinds alone, never from `NodeId`, walk order or hash order. The same facts in any order build the identical tree (tested).

Measured effect of G2(b) [M]: one structural folder across the four datasets, Airflow `/shared`, with 14 hollow projects. It takes Airflow's root from 33 children to 20. README, AutoGPT and Plane are unchanged.

## 4. Group tree ownership

The model has four parts, each with one owner:

- **Facts** (`cartograph-pipeline`) **[I, R-1]**. Discovery records manifest paths (`ManifestInventory`), and `Analysis` carries the read-file list (path, language, parse status, `path-test/1` class). Before R-1 both were consumed inside `run_with_cache` and lost.
- **Tree** (`cartograph-pipeline`, `overview.rs`) **[I, R-3 and R-3.2]**. It is built while `Analysis` is alive:
  - classes, chain merge, membership, residual files and coverage (13.1 §2.1, G1–G8);
  - request and diagnostic counts;
  - the `path-test/1` class of every node, file, request and diagnostic.
- **Aggregation and layout** (`cartograph-graph`) **[P, R-4 and R-5]**. Pure functions over the `ArchitectureGraph` and a plain membership input: node → leaf group, group parent links, node → test class. `cartograph-graph` does not depend on the pipeline, so `pipeline → graph` remains the only dependency between the two (verified in both `Cargo.toml` files).
- **Retention and operations** (`cartograph-desktop`).
  - **[I, R-3]** The tree is built in `session::run` beside `report::compose`, behind an opt-in (`AnalysisOptions::overview`, off by default), so the Tauri path does no extra work.
  - **[I, R-3]** The membership index is kept in the session next to the graph (`AnalysisSession { id, graph, overview: Option<OverviewIndex> }`). The whole `Analysis` is not retained.
  - **[P, R-4 and R-6]** The overview operations (tree, cut, members) are functions of this crate, called by the browser server first and by Tauri commands later, as `edge_evidence` and `blast_radius` are today.

**Group ids.**
- Ids are derived from paths: `"/"` for the repository, `"/" + repo-relative path` for other groups, and `"<kind>"` for unlocated kinds.
- `GroupIndex` is a group's position in the id-sorted group list. It exists only to keep requests short.
- Both are analysis-scoped, like `NodeId` (ADR-0011). Stability across analyses is not promised (ADR-0015 §3).

## 5. Test classification policy

- **One rule, `path-test/1`.** It is a Rust function `classify(path: Option<&str>) -> TestClass` in the pipeline. It reproduces today's TypeScript rule exactly (`model.ts:246`, duplicated in `experiment/tui/src/map.js:28`), restated without a regex (13.1 T1).
- **Its result is `test`, `non-test` or `unknown`.** `unknown` means there is no path to classify; today that is only tables.
- **It is a path heuristic, not a test detector.** Its known misses are listed in 13.1 T1. Any change is `path-test/2`, carried in every payload as `rules.tests`.
- **Edges carry a class pair.** The source and target classes form one of nine buckets.
  - **Test-involved** means **either** endpoint is `test`. These are the five buckets `test>test`, `test>non-test`, `test>unknown`, `non-test>test` and `unknown>test`.
  - The measured nine-bucket matrices sum to each dataset's edge count (13.1 T2).
- **Default: test-involved relationships are excluded,** with the excluded count always visible ("464 relationships involving test paths hidden · Show"). This is D1, approved in the R-4 brief (2026-12-08).
  - **Consequence** [M]: AutoGPT's default overview shows 44 of 508 relationships and no HTTP relationship. All 441 HTTP edges start in test paths.
- **The filter never changes the tree, the layout or coverage.** Groups never disappear. The filter changes only which relationships are counted as visible.
- **One shared path table.** The Rust tests own a table of paths and their expected classes. During the transition a TypeScript test checks `isTestPath` against the same table. The TypeScript and TUI copies are retired once the payload carries the class, the TUI's only under D5.

## 6. Aggregate relationship semantics

**Cut.** A cut is a set of expanded groups; the displayed elements are the groups and symbols it reveals (13.1 §3.3). It is requested in exactly one of two forms:
- **`expanded`**: a list of `GroupIndex` values, closed under ancestors;
- **`expandAll=true`**: every group, file and `<Kind>` groups included, so every displayed element is a symbol.

Sending both, or neither, is a `400`. There is no precedence rule, so a request can never mean something other than what it says.

**Context summaries [P, R-4]** (13.1 §14.2).
- **Why they exist.** An expanded group is displayed as its children, and a symbol carries no file, request or diagnostic figure. Without contexts, the figures a group owns directly would vanish from every view in which it is expanded. Measured under `expandAll`, the loss is Airflow 2,453 requests, 3 diagnostics and 926 read files, and AutoGPT 1,091, 88 and 280 [M].
- **What a context holds.** `CutResult.contexts` lists one `ContextSummary` per expanded group with a non-zero figure. A context holds only the figures that group owns directly (O1–O3):
  - **repository, project or folder group** (structural included): its residual read files, with their `filesFailed` and `languages`;
  - **file group:** the file itself, every request decision on it by status, and every diagnostic on it;
  - **`<Kind>` group:** nothing, so it is never listed;
  - **nested project:** its own residual only. The enclosing project's context excludes it.
  - In every case `context(G) = counts(G) − Σ counts(children of G)`, over non-node figures.
- **What a context is not (O4).**
  - It is metadata, **not a graph node and not an element**.
  - It is never an aggregate endpoint, an internal entry, a hidden relationship or a members key.
  - It carries **no `parts` and no edge count**, so it duplicates no symbol and no relationship.
  - It is **not counted by the initial budget N or by check 5** (§13).
  - It is filter-independent, sorted by `GroupId` and listed only when non-zero.
  - `repositoryOnly.ormAmbiguous` stays outside every context (O5).
- **No item is counted twice.** Each request decision, diagnostic and read file belongs to exactly one displayed group or one context. Each node belongs to exactly one displayed group or symbol. This is required under every valid cut, in both forms, and tested in R-4 (C1–C4, §7).

**Aggregate.** An aggregate has a key `(kind, from, to)`. Its endpoints are tagged `{ type: "group", id }` or `{ type: "symbol", id }`, disjoint, and never equal. An aggregate exists iff at least one graph edge of that kind runs between the two displayed elements.
- **Kinds are never merged.**
- **`count`** is the number of underlying edges, parallel edges included, under the current test filter.
- **The confidence histogram** is keyed by `(provenance, value)` and covers the counted members. It sums to `count`. `deterministic` is shown beside it but is not a key, because provenance determines it.

**Visible and hidden relationships are separate lists:**

| List | Contains | Drawn? | Carries |
|---|---|---|---|
| `aggregates` | Keys with **`count ≥ 1`** (at least one visible member) | **Yes**, as a line | `count`, `hidden` (members the filter removed; `0` under `include`), `classes` (visible members, Σ = `count`), `hiddenClasses` (hidden members, Σ = `hidden`), `testInvolved`, distinct sources/targets/pairs, the confidence histogram, `direct` |
| `hiddenRelationships` | Keys with **`count = 0` and `hidden ≥ 1`**: every member was removed by the filter. Always empty under `include` | **Never** | `hidden`, `hiddenClasses`, `reason: "test-filter"`. **No `count`, no confidence, no `direct` field**, so it cannot be rendered or read as an established dependency |

**Rules for the two lists.**
- **One key, one list.** A key appears in at most one of the two lists.
- **Same keys under both filters.** The union of the two lists' keys is identical under `include` and `exclude`. The filter creates nothing and loses nothing.
- **Same id under both filters.** A hidden relationship has the same `id` its aggregate has under `include`, so "Show test paths" keeps the selection.
- **Sort order.** Both lists sort by `(kind, from, to)`:
  - `kind` by its serialised kebab-case name, compared byte-wise;
  - endpoints with groups before symbols, groups by `GroupId` byte-wise, and symbols by `NodeId` numerically.

  `AggregateId` strings are opaque and are never the sort key.
- **Wording for hidden relationships.** A hidden relationship appears only in the inspector and the hidden-relationships list: "Not shown: 12 relationships of kind call between X and Y. All involve test paths and are hidden by the test filter. Show test paths to see them." `hiddenClasses` supplies the breakdown ("8 start in test paths, 4 end in them"). It never says "depends on".
- **Members query.** For any key and filter, `GET /api/overview/members` returns `EvidenceRecord` rows, paged with a total order (13.1 §3.4).

**Internal entries.** These are relationships with both endpoints under one displayed element, reported per element and per kind as `InternalEntry { element, kind, count, hidden, classes, hiddenClasses, testInvolved }`. They are never lines, and are listed when `count + hidden ≥ 1`.

**Refusals.**
- Refused request decisions are never edges. They are counted on the file group of their `clientFile`. When that file group is expanded, they are counted in its context.
- Ambiguous ORM models have no location (`orm.rs:266`), so they are reported at repository level only.

**Initial cut [P, R-5]** (13.1 §6 and §14.3). The tree carries one engine-computed `initialCut`, so every client shows the same first screen. Two parameters govern it, and nothing else:
- **K** is the most children a group may reveal when it is expanded **automatically**. An explicit expansion always shows every child.
- **N** is the most displayed elements, groups plus symbols, on the first screen. Contexts are not elements and do not count toward N.

**The algorithm:**
1. **Small graphs.** If `Totals.nodes ≤ N`, everything is expanded.
2. **Start set and rule A.** Otherwise, start from the repository's children plus the `<Kind>` groups. This start set is the floor.
   - If it has more than N elements, the initial cut **is** the start set.
   - It is flagged `initialCut.overBudget = true`, with `floor` reported, so the excess is stated rather than hidden.
   - **No top-level group is ever hidden,** folded or replaced to meet N.
3. **Structural pass and rule C.** Repeatedly expand the heaviest displayed, collapsed, ordinary folder with a project beneath it, but only if:
   - it has ≤ K children;
   - the result stays ≤ N;
   - its weight is > 0, where weight = `parts.total` + Σ requests.

   **A folder with no mapped code (weight 0) is never auto-expanded.** It stays collapsed with its counts. This is a general rule, not a dataset special case. On the four datasets it affects only Airflow `/shared`.
4. **Fallback.** Only when there are no project roots does the same loop run over any collapsed group.
5. **Projects are never auto-expanded** once structure is visible.

**What the algorithm never does:**
- create a synthetic element (no overflow, fold or "more" group);
- hide a group;
- change a count;
- change a relationship.

A long row of repository children is a layout question for R-5 and R-7 (§9), decided from the R-10 screenshots. It is never a change to the cut.

**K and N are provisional** test parameters until R-10 (D4). Measured thresholds on the engine's tree [M]:
- README shows 4 for N ≥ 4.
- AutoGPT shows 5.
- Plane shows 7, or 18 iff K ≥ 12 and N ≥ 18 (`packages` has 12 project children).
- Airflow's floor is 20, so it is `overBudget` for N < 20. For N ≥ 20 nothing further qualifies: `providers` has 82 children, and `shared` has weight 0.

## 7. Conservation invariants

Each invariant below is a Rust property test over random cuts, in both cut forms, under both filters, on every fixture.

**Per aggregate, hidden relationship and internal entry:**

| | Invariant |
|---|---|
| A1 | Σ `classes` = `count` |
| A2 | Σ `hiddenClasses` = `hidden`. `hiddenClasses` is 0 outside the five test-involved buckets |
| A3 | Under `include`: `hidden = 0` everywhere and `hiddenRelationships = []`. Under `exclude`: `classes` is 0 in the five test-involved buckets, and `hidden = testInvolved` |
| A4 | Σ confidence counts = `count`; the distinct counts are ≤ `count`; every `aggregates` entry has `count ≥ 1`; every `hiddenRelationships` entry has `hidden ≥ 1` |
| A5 | Members `total` = `count` under `exclude` (0 for a hidden relationship) and `count + hidden` under `include` |
| A6 | Keys are unique across both lists, and the union of keys is the same under both filters |

**Per edge kind k, for every cut and both filters:**

| | Invariant |
|---|---|
| K1 | `total_k = excluded_k + aggregated_k + internal_k` |
| K2 | `excluded_k = testInvolved_k` under `exclude`; `excluded_k = 0` under `include` |
| K3 | `testInvolved_k = Σ testInvolved (aggregates) + Σ hidden (hidden relationships) + Σ testInvolved (internal)`. This is the check that the exclusion count equals the sum of all test-involved relationships |
| K4 | `excluded_k = Σ hidden` over the aggregates, hidden relationships and internal entries of kind k |
| K5 | `aggregated_k = Σ count` over aggregates; `internal_k = Σ count` over internal entries |
| K6 | `Σ_k total_k = Totals.edges` |

**Coverage, parts, requests and diagnostics, for every cut** [P, R-4] (13.1 §14.2). These replace the earlier "displayed elements plus expanded residuals" sentence, which lost the figures owned directly by expanded file groups.

| | Invariant |
|---|---|
| C1 | For every non-node figure (each `coverage` split, `languages`, `requests` by status, `diagnostics`): Σ over displayed groups + Σ over contexts = the repository figure, component by component (`test + nonTest + unknown = total`) |
| C2 | Σ `parts` over displayed groups + one per displayed symbol, by its class = `Totals.nodes`, component by component |
| C3 | Every context figure is ≥ 0. A folder-level context holds only its residual read files. A file context has `filesRead.total` ≤ 1. No `<Kind>` context is listed |
| C4 | Each decision, diagnostic and read file is attributed to exactly one displayed group or one context. Each node is attributed to exactly one displayed group or symbol. A context names only an expanded group, never a displayed one |

The relationship side is unchanged: K1–K6 count edges between displayed elements only, and contexts are not elements. A scratch model of C1–C4 conserved on all four datasets under `expandAll` and 500 random cuts each, with no negative figure [M]. That is evidence for the design, not an implementation.

## 8. Evidence and confidence ownership

- **One evidence store: the graph.**
  - The only home of kind, confidence, provenance, evidence, location and commit is `cartograph_core::Edge`.
  - Overview aggregates and member rows are computed from `session.graph()`, the same `Edge` values `AnalysisSession::evidence` reads. Member rows are built by the same `record` function (`evidence.rs:200`), so a member row and `/api/evidence` cannot disagree.
  - There is no second edge-evidence store.
  - Hidden relationships hold counts only. Their evidence is reached through the members query with `tests=include`.
- **Efficient paging.** `ArchitectureGraph::edge` is a linear scan (`lib.rs:222-224`), so a members page iterates the graph once rather than calling `evidence()` per row.
- **`deterministic` stays derived,** from provenance (`provenance.rs:56`).
- **Calibration has one source (D8, approved 2026-12-08).**
  - **Today.** `calibrated` is a literal `false` in three places (`cartograph-desktop/src/evidence.rs:218`, `cartograph-desktop/src/blast.rs:148`, `cartograph-cli/src/blast_cmd.rs:127`, verified on `upstream/main` `5ebdc00`).
  - **Decided.** One authoritative calibration value lives in `cartograph-core`, beside the core confidence metadata (`Confidence`, `Provenance`).
  - **Who reads it.** Evidence (`/api/evidence` and `edge_evidence`), BLAST (desktop and CLI), the CLI's own outputs and the Aggregate Overview all consume that one value.
  - **Downstream crates add no flag.** No crate defines its own calibration flag, constant or configuration. The overview does not add a fourth literal.
  - **Compatibility is unchanged.** The existing `calibrated` fields keep their names, types and positions. While the value is `false`, every output stays byte-identical, and every existing test asserting `calibrated == false` keeps passing unmodified.
  - **Not yet implemented [P, R-4].** Replacing the three literals is R-4 work. No calibration code exists yet.
- **Confidence remains an uncalibrated prior.** The overview says so wherever it shows confidence.

## 9. Hierarchical overview layout

**Ownership.** A new function in `cartograph-graph`, beside `layout` and `layout_stable`:
- its input is a plain hierarchy (parent links, leaf membership, weights), not pipeline types;
- its output is `Group.region { x, y, r }` and `OverviewNode { x, y }`, copied verbatim by clients;
- it is computed once per analysis for the whole tree.

**Invariants, each a Rust test:**

| | Invariant |
|---|---|
| I1 | **Verbatim:** clients copy coordinates without arithmetic, checked by a bit-equality test as in ADR-0017 |
| I2 | **Containment:** for every child c of group p, `dist(c, p) + r_c ≤ r_p`, computed on the emitted `f64` values. Every symbol lies inside its leaf region |
| I3 | **Sibling separation:** `dist(a, b) ≥ r_a + r_b` for any two siblings |
| I4 | **Bounded and finite:** everything lies within `[-extent, extent]`, with no NaN or infinity |
| I5 | **Deterministic:** bit-identical output for the same input, including under shuffled insertion order. It follows ADR-0015 §3's method: ordering by path and semantic identity, never by `NodeId` or `HashMap` order, and a fixed hash for seeds |
| I6 | **Cut-independent:** expanding or collapsing moves nothing |

**Algorithm (assumption).** A deterministic bottom-up circle packing. Symbols are placed inside each leaf by the existing intra-cluster relaxation, factored out with `layout::layout`'s output unchanged, which the golden test proves. Its cost is benchmark B2.

**Camera rules.**
- Fit on entering the view, on "Collapse all" and on an explicit "Fit";
- **never** on expand or collapse;
- the test filter never moves the camera.

## 10. Separation from the existing flat scene

| Unchanged | Guard |
|---|---|
| `layout::layout` and its contract (ADR-0015) | `the_golden_layout_does_not_drift` (`cartograph-graph/tests/layout_contract.rs:374`) passes unmodified |
| `Scene` and its key set (ADR-0017) | `the_scene_carries_no_analysis_payload` (`cartograph-desktop/tests/scene.rs:220`) passes unmodified |
| `AnalysisPayload`, `analyze_repository`, the desktop map (`App.tsx` scene clusters) | Byte-identical payloads; desktop tests unchanged |
| Task 12 Explorer views, `GraphView`, `buildGraph` | Existing tests pass unmodified; the overview has its own builder and component |
| `EvidenceRecord` and `/api/evidence` semantics | Rows reuse `record`; no field changes |

**What the overview adds, all new and additive:**
- an `OverviewTree` payload, served by its own route;
- an `OverviewIndex` in the session, behind a flag.

Neither widens the scene or the layout. The overview's counts are engine analysis delivered as data, as `report::compose`'s counts already are (ADR-0024 §B).

## 11. Browser-first implementation boundary

- **The browser Explorer is the first client.** It gets `GET /api/overview`, `/api/overview/cut` and `/api/overview/members` on the loopback server (ADR-0024, Proposed).
- **The renderer is separate and browser-only.** The desktop's `App.tsx` does not import it.
- **ADR-0024's status is not changed by this ADR.** If ADR-0024 is rejected, everything in §§3–9 still stands as engine work, and the first delivery surface becomes Tauri (§12).

**Request limits are unchanged.**
- The request head stays capped at 16 KiB and the body at 1 KiB (`experiment/browser-explorer/server/src/main.rs:46-47`).
- Cuts travel as `GroupIndex` numbers or `expandAll=true`, never as path lists.

## 12. Compatibility with Tauri, MCP and the TUI

- **Tauri (later parity phase, after browser validation, D6).** Three commands call the same `cartograph-desktop` overview functions with the same error kinds. Until then `analyze_repository` and its payload are byte-identical.
- **MCP.** `map` may adopt the same tree later (D5). That would fill ADR-0020 §A's undesigned A4 data model from a library layer, as ADR-0020 requires. This ADR does not change MCP, and does not claim to be A4's design.
- **TUI.** It may adopt the payload's test classes and tree later (D5), retiring `map.js:28`'s copy of the regex.
- **Application identity.** If ADR-0022 defines it, the reserved `application` kind adopts that definition. Until then nothing is called an application.

## 13. Performance and safety constraints

### `expandAll` and the element cap

**Validation order.** The first failure is returned. **No partial cut is ever returned**, and nothing is truncated.

| # | Check | Response (existing statuses only) |
|---|---|---|
| 0 | Head over 16 KiB (existing reader, before routing; unchanged) | `400`, `bad-request`, "request head too large" |
| 1 | Shape: `analysis` missing; neither or both of `expanded`/`expandAll`; `expandAll` ≠ `true`; `tests` missing or not `include`/`exclude`; a repeated parameter; a non-integer `expanded` token | `400`, `bad-request` |
| 2 | No analysis yet / `analysis` not current | `409`, `noAnalysis` / `staleSelection` (existing kinds) |
| 3 | `expanded` names an index that does not exist | `404`, `unknownGroup` (new kind; the server's 404 arm, `main.rs:268-273`, gains it) |
| 4 | `expanded` is not closed under ancestors | `400`, `invalidCut` (new kind), naming the first index whose parent is missing |
| 5 | The displayed-element count (groups plus symbols; context summaries are not elements and are not counted) is above `MAX_CUT_ELEMENTS` | `400`, `cutTooLarge` (new kind) |
| 6 | Otherwise, aggregate | `200`, `CutResult` |

**How the cap is checked.**
- Check 5 counts elements from the retained tree **before** any aggregation, so a rejected cut costs O(groups).
- `MAX_CUT_ELEMENTS` is one server-side constant, applied to **both** forms. Its value is chosen in R-6 from benchmarks B1 and B3. For scale, Airflow under `expandAll` would display 3,075 elements and carry 1,511 context summaries [M]. The contexts add payload but no elements, so B1 and B3 should measure their size alongside the element count.

**What `expandAll` bypasses, and what it does not.**
- It bypasses the **initial-screen** parameters K and N, which govern only `initialCut`.
- It never bypasses `MAX_CUT_ELEMENTS`. No form does.
- The initial cut is itself required to satisfy `N ≤ MAX_CUT_ELEMENTS`. A `budget` parameter above the cap is `400`, `bad-request`.
- **Open for R-5 and R-6:** under rule A the initial cut may exceed N, up to its floor. No rule is yet stated for a floor above `MAX_CUT_ELEMENTS`, a repository with more top-level groups than one view may show. The measured floors are 3 to 20, so no dataset reaches it. R-6 must state the behaviour without hiding a group or inventing one, consistent with §6.
- **Resolved by owner approval (R-6 brief, 2026-12-09):** the start set alone is exempt from `MAX_CUT_ELEMENTS` up to an absolute ceiling, and a floor above the ceiling is `repositoryTooWide` (see the update note at the top). The values are pending (`R-6-api-design.md` §12).

**The `cutTooLarge` body** is the existing `DesktopError { kind, message, hint }`, plus one new optional field, serialised only when present:

```json
{ "kind": "cutTooLarge",
  "message": "This view would show 3,075 elements. The most one view can show is <MAX_CUT_ELEMENTS>.",
  "hint": "Expand a smaller group, or collapse one first.",
  "cutLimit": { "requestedElements": 3075, "maxElements": <MAX_CUT_ELEMENTS>, "form": "expandAll" } }
```

Every existing error body stays byte-identical, because `cutLimit` is absent from them.

**After a rejection.**
- The server holds no cut state: every request names its whole cut. A rejection therefore changes nothing.
- The client keeps showing its last successful cut and states the two numbers.
- The user can expand any smaller branch, or collapse one to make room.
- A test asserts that a smaller cut sent after a `cutTooLarge` returns exactly what it returns when sent first.

**Advisory pre-checks, never the gate.**
- The tree carries `limits.maxCutElements` and, per group, `revealed`: the elements its expansion shows.
- The client may grey out "Expand all" (when there are more symbols than the cap) or an oversized expansion, and say why.
- The server's check remains the only gate.

### Other constraints

- **Members paging.** The page size has a server cap. A larger `limit` is `400`, `bad-request`, never silently clamped. Pages are totally ordered and immutable within an analysis.
- **Bounded cost.**
  - The tree and index are built once per analysis, behind a flag; the desktop path does no extra work.
  - A cut costs O(nodes + edges) over the retained graph.
  - Benchmarks B1–B8 are gated at R-10.
- **Local only.** No new listener, egress or dependency is introduced. Source excerpts keep ADR-0024 §D's cited-source rule.
- **No new client analysis (RULE 002).** Every count, class, region and limit comes from the engine. Clients only render, sort for display and explain.

## 14. Alternatives considered

| Alternative | Why not |
|---|---|
| Amend ADR-0015 so the flat layout nests | It would change accepted coordinates, the golden test and the desktop map for a browser-first feature. A separate layout gives containment without that risk |
| Widen the `Scene` with groups and counts | It would break ADR-0017's pinned key set and ship analysis on every node |
| Group in TypeScript, as the Explorer's layer grouping does today | Analysis in a client (RULE 002); a second copy for every client; no conservation |
| Call a manifest folder an "application" | Measured false roots (`setup.py`, `manage.py`, a template `package.json`), and it would pre-empt ADR-0022 |
| Include `setup.py`, `setup.cfg` or `manage.py` as markers | False roots on AutoGPT (13.1 §1.1) |
| Synthetic "fold" groups | They are not tree facts and break the partition. A collapsed folder already is the fold |
| Folder policy A (R-3.1): a folder exists only with a named file under it, the pre-R-3.2 rule | It leaves Airflow's 14 `shared/*` projects as repository children, a root of 33. It also hides a real branch point that the directory layout states |
| Folder policy B (R-3.1): every ancestor of a project is a folder | It creates single-child chains and folders that no branch requires. G2(b) keeps only true branch points of two or more project-bearing sub-folders |
| Synthetic overflow element on the initial cut (13.1 §14.3, option B) | It is not a group of the tree. To conserve, it must carry its members' sums and act as an edge endpoint, or its edges disappear. Either way it is a synthetic group under another name. Rejected for the cut; a compact row of children may still be a layout choice (§9) |
| Hide top-level groups to meet N | Silent loss of real structure. Rule A shows the floor and reports `overBudget` instead |
| Auto-expand a folder with no mapped code | It fills the first screen with hollow projects (Airflow `shared`: 14 of 33 elements at K ≥ 14, N ≥ 33). Rule C keeps it collapsed with its counts |
| No context summaries; rely on residuals alone | An expanded file group's requests, diagnostics and read file would vanish from every view that expands it (Airflow `expandAll`: 2,453 requests lost). Contexts restore conservation without new endpoints |
| Return all-hidden aggregates in `aggregates` with `count: 0` (13.1 before R-0) | A zero-count entry in the drawable list can be drawn or read as a dependency by mistake. A separate typed list cannot |
| Truncate an oversized cut, or return a partial one | Silent loss. A structured `400` is explicit, and the user chooses what to expand |
| Raise the 16 KiB head limit | Unneeded: indices and `expandAll` fit. The limit is a recorded mitigation in ADR-0024 |
| Keep the whole `Analysis` in the session | More memory than needed. The tree and a membership index are enough |
| Community detection for groups | Still deferred, as in ADR-0015 §1. Directories and manifests are facts the reader recognises |

## 15. Consequences and accepted limitations

**Consequences.**
- One engine-owned model, testable in Rust, which every client can consume unchanged.
- New Rust surface: a pipeline tree module, graph aggregation and layout functions, desktop retention and operations, and three server routes. Plus three new error kinds and one optional `DesktopError` field.
- The browser Explorer gains an Architecture view beside the flat views. It is not the default until R-10.

**Accepted limitations.**
1. **The test rule is a path heuristic.** Django `tests.py`, `.pyi`/`.mts`/`.cts` test files and `fixtures/`/`mocks/` folders are missed. A production folder named `testing` or `e2e` is matched.
2. **Manifests are not parsed,** so template manifests create project roots.
3. **No application identity** until ADR-0022 or an owner declaration exists.
4. **AutoGPT's default view is sparse.** Excluding test paths leaves 44 of 508 relationships and no HTTP relationship. That is what Cartograph established, and the header says so.
5. **Ambiguous ORM models are repository-level only,** and accesses to them are not countable.
6. **Two coordinate systems.** A node has scene coordinates and overview coordinates. Identity is shared through `NodeId`; cameras are not.
7. **Ids are not stable across analyses** (G8, ADR-0015 §3). Member-page repeatability across analyses is unverified.
8. **The flat map keeps its limitation L1.**
9. **Nothing is validated visually yet.** K and N are provisional test parameters until R-10 (D4).
10. **The first screen can exceed N.** Under rule A, a repository with many top-level groups shows them all, with `overBudget` set. Airflow's floor is 20, 6 of them hollow projects. Whether a compact layout is needed is decided from the R-10 screenshots, never by hiding groups.
11. **Structural folders move residual homes.** An unnamed read file lying directly in a structural folder counts there rather than on the next group up. No node, request, diagnostic or named file changes group. No dataset currently has such a file: Airflow `/shared` has residual 0.
12. **Contexts add payload.** Airflow `expandAll` carries 1,511 context summaries beside 3,075 symbols [M]. Their size is measured in R-6 (B1, B3).

## 16. Implementation roadmap and dependencies

| # | Slice | Depends on | Status (2026-12-08) |
|---|---|---|---|
| R-0 | This ADR and decisions D1, D2, D3, D8, D9 and D11 | — | Drafted; ADR still Proposed |
| R-1 | Engine retains facts (manifest paths, read-file list), plus the discovery validation that settles Plane `apps/admin` | **R-0 approval: at minimum D2, D3 and D9, plus the owner's go-ahead on this ADR's direction** | Implemented, uncommitted. `apps/admin` settled as a hollow project with 95 read files |
| R-2 | `path-test/1` in Rust, and the shared path table | R-1; D1 | Implemented, uncommitted |
| R-3 | Group tree and retained index (R-3.2 added G2(b) structural folders) | R-1, R-2; D11 | Implemented, uncommitted; the tree is not yet serialised |
| R-4 | Cut aggregation, both forms, hidden relationships, **context summaries**, A1–A6, K1–K6 and **C1–C4**, single calibration source | R-3; D1 and D8 (approved) | Implemented, uncommitted (no routes; see `R-4-aggregate-relationships-report.md`) |
| R-5 | Overview layout (I1–I6) and initial cut with **rules A and C** | R-3 | Not started |
| R-6 | Server routes, validation order, `MAX_CUT_ELEMENTS`, serialised `structural` and `contexts`; the floor-above-cap behaviour (§13) | R-4, R-5; ADR-0024 status | Not started |
| R-7 | Overview renderer, browser only | R-6 | Not started |
| R-8 | Architecture entry, not the default | R-7 | Not started |
| R-9 | Search, locate, and TRACE/BLAST projection | R-8 | Not started |
| R-10 | Validation gate: B1–B8 and the visual pass; D4 values (K, N); the default-view decision | R-9 | Not started |
| R-11 | Tauri parity | R-10; D6 | Not started |

**Addendum, 2026-12-23.** The table keeps its 2026-12-08 statuses. Current ones:

| # | Status (2026-12-23) |
|---|---|
| R-0 | Done: this ADR is accepted |
| R-1 to R-6 | Implemented and on `main` since 2026-12-14 (pull request #157). The §13 open values were set in R-6 and are recorded in `experiment/api-contract.md` |
| R-7 to R-9 | Implemented in the browser front end: renderer, Architecture entry (not the default), search, locate and TRACE/BLAST projection |
| R-10 | Validation gate run, with two follow-ups: R-10.1 (remediation) and R-10.2 (readability). K and N are still provisional and the Report is still the default. Results, including what is not met, are in `experiment/architecture-overview-acceptance.md` |
| R-11 | Not started, not authorised |

**Acceptance.** As is the repository's practice (ADR-0015 and ADR-0016 were accepted with their first slices), this ADR may stay Proposed while R-1 proceeds on a branch with the owner's go-ahead. It is accepted only by the owner, and nothing merges to `main` without that approval.

**Decisions** (full register in 13.1 §13.3):

| ID | Question | Recommendation | Status |
|---|---|---|---|
| D1 | Test relationships | `path-test/1`; excluded by default; hidden counts always visible | **Approved** (R-4 brief, 2026-12-08); implemented in R-4 (uncommitted) |
| D2 | Project boundaries | `package.json` and `pyproject.toml` only; called project folders | Approved, as reported in the R-1 brief |
| D3 | Crate ownership | Pipeline: discovery, facts, tree, test classes. Graph: aggregation and overview layout. Desktop: retention and operations over the existing evidence source | Approved, as reported in the R-1 brief |
| D8 | Calibration | One authoritative value in `cartograph-core`, beside the confidence metadata. Evidence, BLAST, the CLI and the overview read it; no downstream flag; existing `calibrated` fields and outputs unchanged (§8) | **Approved** (Task 13.4 brief, 2026-12-08); for R-4 |
| D9 | ADR structure | This one ADR, with separate model (§§3–8) and layout (§9) sections | Proposed, awaiting owner |
| D11 | Empty projects | Show hollow project groups, when the engine's discovery list verifies them | Approved, as reported in the R-3 brief; verified by R-1 |
| — | Folder existence | Policy B2: G2(a) named file, or G2(b) two or more project-bearing branches (§3) | Approved (R-3.3 brief); implemented in R-3.2 |
| — | Expanded-group context summaries | O1–O5 and C1–C4 (§6, §7) | Approved (R-3.3 brief); for R-4 |
| — | Initial cut, rule A | Never hide top-level groups; show the floor and report `overBudget` (§6) | Approved (R-3.3 brief); for R-5 |
| — | Initial cut, rule C | Never auto-expand a folder with no mapped code (§6) | Approved (R-3.3 brief); for R-5 |
| — | Synthetic overflow groups | None, in the tree or the cut (§2, §14) | Approved (R-3.3 brief) |
| D4, D5, D6, D7, D10 | K/N values; MCP/TUI adoption; Tauri commands; request limits; ORM claimant files | As 13.1 §11. K and N stay provisional until R-10 | Deferred |

Approving these decisions did not accept this ADR; the project owner accepted it separately, on 2026-12-23 (see the acceptance record).
