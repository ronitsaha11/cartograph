# Architecture Overview: integration notes (2026-12-23)

How the browser front end of the Aggregate Architecture Overview (R-7 to R-10.2,
[ADR-0025](../docs/adr/ADR-0025-aggregate-architecture-overview.md)) was brought
onto `main`. It was built on `40d8c87`, the R-6 engine as proposed in pull
request #138. `main` holds that engine through pull request #157, plus a large
body of resolver, router, import and ORM work that landed separately.

Base: `main` at `1351b0bd8b3a17f8acd3c46814b946a09a74c55d`.

## Order applied

Each workstream was applied as its own patch, in order, to `main`'s tree. The
old engine tree was never copied over `main`. Every patch applied without a
conflict or a three-way merge.

| Workstream | From | To | Files |
|---|---|---|---|
| R-7 renderer | `40d8c87` | `bdeadc0` | 36 |
| R-7.1 performance | `bdeadc0` | `bd2526a` | 11 |
| R-8 Architecture view | `bd2526a` | `1029d66` | 33 |
| R-9 navigation | `1029d66` | `f2f2be8` | 28 |
| R-10 validation harness | `f2f2be8` | `61cedc0` | 2 |
| R-10.1 remediation | `61cedc0` | `b569c44` | 27 |
| R-10.2 readability | `b569c44` | `5d2634e` | 13 |

Immediately after the last patch, all 92 files were identical to `5d2634e`
except `.gitignore`, which keeps `main`'s other changes. None of the 92 is a
Rust file, so `main`'s discovery, `read_files` and resolver work is untouched.

## What `main` changed underneath

`main`'s engine reads the same repositories differently from `40d8c87`. No
front-end product code needed a change for it: everything on screen comes from
the API. The figures differ, so results measured on the old engine were
measured again, not carried over.

| Repository | Then | Now | Why |
|---|---|---|---|
| Airflow (`9b43d6abc0`) | 3,075 nodes, 1,531 groups | 3,400 nodes, 1,563 groups | More Python calls, imports and ORM accesses are resolved |
| AutoGPT (`601093d`) | 508 relationships | 162 relationships, 180 nodes | `main` withholds the path of a FastAPI router whose mount it cannot identify, instead of matching its bare path. Most of the lost edges were HTTP calls from tests |
| Plane (`18caf80`) | 18 elements in the first view | 18, the same 17 projects | No change in the first view |

The figures quoted in ADR-0025 are those of its drafting dates.

## Adaptations

All are in validation code, and each keeps its assertion.

1. **`architecture.acceptance.test.ts`, the AC4 walk.** It requires that a
   scripted walk opens at least one file. On the new Airflow tree, 22 steps no
   longer reach one. The walk now treats 22 as a minimum and goes on until it
   has. Conservation is checked at every step, so this only adds checks.
2. **`architecture_validation.mjs` and `navigation_visual.mjs`.** They named
   symbols by NodeId, which is valid for one analysis by one engine (ADR-0011).
   They now name a symbol by label and file and look it up on the server under
   test. A lookup that does not find exactly one node stops the run.
3. **`navigation_visual.mjs` totals.** Expected TRACE, BLAST, Gaps and
   Diagnostics figures were constants of the old engine. They are now counted
   from the API's answers by `live_facts.mjs`, which shares no code with the
   page.
4. **AutoGPT's sample symbol.** `callback` in the integrations router has no
   node any more, for the reason in the table. `downloadArtifact` replaces it.
5. **`navigation_visual.mjs` browser start and stop.** It now passes the flags
   that keep Edge drawing a covered window, as R-10 recommended, and closes the
   browser itself between sizes. The framing check is unchanged.

Outside the stack, one comment in `desktop/src/browser/api.ts` was corrected
after the security review.

## Unchanged by the integration

The Report is still the default view. K = 12 and N = 30 are still provisional.
Graph and evidence semantics, the aggregate meaning, coordinates, hierarchy,
API contracts, confidence, provenance and the conservation rules are as they
were on `main`. R-11 (Tauri parity) has not been started.
