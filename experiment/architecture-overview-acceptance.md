# Architecture Overview: acceptance evidence (2026-12-23)

Every figure under "Current result" was measured on the integrated tree on
2026-12-23, except where a section says 2026-12-25. None is carried over. "Previous result" is R-10 or R-10.2, measured
on the older engine `40d8c87`; [the integration notes](architecture-overview-integration.md)
say why some differ.

Conditions: Windows 11, 16 logical cores, Edge driven over DevTools, production
bundles, release server. Plane `18caf80`, Airflow `9b43d6abc0`, AutoGPT `601093d`,
the README demo, and two generated repositories (10,000 symbols; 400 files in one
folder). K = 12 and N = 30, provisional.

## Criteria of the design

| Criterion | Dataset | Previous result | Current result | Status | Evidence |
|---|---|---|---|---|---|
| AC1 First view; `packages` open only if K ≥ 12 and N ≥ 18 | Plane | 18 elements, `apps/admin` hollow | The same; 7 elements at N = 17 or K ≤ 11 | Pass at K = 12, N = 30 | live acceptance, API sweep |
| AC2 Frontend requests stated honestly | AutoGPT | 289 requests, 0 connected, 224 in tests | The same; 95 and 44 on the main of 2026-12-30 (below) | Pass | live acceptance |
| AC3 Exactly the 20 top-level groups; over budget only if N < 20 | Airflow | 20 elements | The same; over budget at N = 19, 18, 17 | Pass | live acceptance, API sweep |
| AC4 Every relationship counted once at every step, both test filters | all four | 6 / 22 / 22 / 22 steps, 0 refused | README 6, AutoGPT 22, Plane 22, Airflow 39 steps, 0 refused | Pass | live acceptance |
| AC5 Every aggregate opens its members and their evidence | README, AutoGPT, Plane | 6 / 6 / 1,288 rows | The same; Plane in 32 pages | Pass; **Airflow by sample only**, as before | live acceptance, error scenarios |
| AC6 Search, Locate, TRACE and BLAST land on the right groups with the right counts | all four | Passed | Passed; totals counted independently from the API | Pass | live acceptance, navigation scenarios |
| AC7 Coverage line present and correct | all four | Passed | Passed | Pass | component tests, screenshots |
| AC8 Benchmarks recorded; no regression in Report, Whole system, Gaps, Diagnostics | all | Passed, with findings later fixed | 194 navigation steps, 0 failed | Pass | below |
| AC9 Too large a view is refused, and the last one is kept | Airflow | `cutTooLarge` | 3,400 elements asked, 2,000 allowed, refused; recovery passes | Pass | API sweep, error scenarios |
| AC10 Nothing synthetic, no child hidden | all | Passed | Passed | Pass | engine tests, live acceptance |

## Interaction and robustness

| Criterion | Dataset | Previous result | Current result | Status |
|---|---|---|---|---|
| Browser answers equal the CLI's | README, Plane, AutoGPT, Airflow | – | 179 / 179 / 179 / 180 checks, 0 failed | Pass |
| Failed, busy and refused requests recover | Plane, AutoGPT, Airflow | 63 cases, 0 failed | 63 cases, 0 failed | Pass |
| Gaps and Diagnostics from a group, and back | Plane, AutoGPT, Airflow | Passed | Passed, 1280×800 and 400×900 | Pass |
| Small screen, 400×900 | all | No sideways scroll | No sideways scroll, no overflow | Pass; dense views need the key |
| WebGL failure and context loss | Plane | 8 cases, 0 page errors | The same 8 cases and a normal run, 0 page errors; back to WebGL after a loss | Pass |
| Re-scan keeps nothing | 10,000 symbols | 0 objects kept | 0 objects kept over 4 re-scans | Pass |

## Readability

Canvas runs, every scene at four sizes, counted from the layout's own record over
the 216 scenes both runs have.

| Collapsed groups on screen | 2026-12-23 (8,481) | 2026-12-25 (8,498) |
|---|---:|---:|
| Named on the map (title or leader title) | 2,753 | 3,455 |
| Numbered on the map, named in the key | 4,050 | 3,679 |
| Named **only** in the map key | 1,678 | 1,364 |
| Not identified at all | 0 | 0 |
| Overlapping texts or badges; badges with a wrong count | 0 | 0 |

On 2026-12-25 small groups were given their short name first, and groups inside an
open one their name within it.

**Correction.** This section first said 1,244 of 8,296 groups (15%) were named only
in the key. That was too low: the script credited one title to every nearby group
whose name began the same way. It now credits the nearest one, and agrees with the
layout's record in all 218 scenes. R-10.2's figure, 1,233 of 8,353, came from the
same script and has not been recounted.

**This is not complete on-map readability.** 1,364 groups, 16%, have no mark on
the map. They can be found by name in the key, by pointing at them, or by
selecting them. Being listed in the key is not the same as being readable on the
map. The densest views depend on it most, such as Airflow's `providers`. Many
titles are also shortened to fit.

## Performance

| Measure | Previous | Current |
|---|---|---|
| Click to first frame, WebGL, 825 interactions, p50 / p95 / max | 11.3 / 68.0 / 409 ms | 11.0 / 52.3 / 169 ms |
| The same on Canvas, 275 interactions | 9.6 / 68.8 / 522 ms | 9.0 / 51.9 / 225 ms |
| 400-file folder, 400 expansions: click to first frame p50 / p95 / max | 178 / 233 / 263 ms | 146 / 182 / **376** ms |
| The same: renderer work p50 / p95 / max | 67 / 93 / 143 ms | 71 / 95 / **218** ms |
| The same: camera motion, median / p95 per frame | 26.3 / 31.0 ms | 26.4 / 32.6 ms |
| Heap after 20 / 40 / 60 expand and collapse cycles | 14.29 / 14.29 / 14.37 MB | 14.29 / 14.39 / 14.46 MB |
| Heap after a re-scan | 36.09 MB | 36.08 MB |
| Waits for the GPU before the first frame | 0 | 0 |

The engine, the server and the machine's state all differ between the two
columns, so a smaller number is not claimed as an improvement. The slowest single
expansion in the dense folder got slower, on one run.

Repeated on 2026-12-25 after the label change, three runs of the 400 expansions,
click to first frame p50 / p95 / max: 71 / 105 / 169, 147 / 184 / 342 and
119 / 169 / 225 ms. The spread between runs of the same code is not explained.
Proposed budget, waiting for the owner: p95 within 250 ms and max within 500 ms.
`architecture_validation.mjs --mode dense --budget 250:500` checks it.

## Repeated on 2026-12-30, on the main of that day (`de5160f`)

[The integration notes](architecture-overview-integration.md) list what `main`
changed and the expected values that followed.

| Check | Result |
|---|---|
| Live acceptance on the four repositories | 24 of 24 |
| Browser answers equal the CLI's: README, Plane, AutoGPT, Airflow | 179 / 179 / 179 / 177 checks, 0 failed |
| Navigation scenarios, 1280×800 and 400×900 | 5 of 5 runs, 0 failed steps |
| Error and recovery scenarios; WebGL failure | 3 of 3 and 1 of 1 runs, 0 failed |
| Label scenes on Canvas, four sizes | 217 scenes: 0 overlaps, 0 wrong counts, 0 groups unidentified |
| Named only in the key, the 215 scenes of all three runs | 1,345 of 8,460 before, 1,345 of 8,445 now (16%) |
| 400-file folder, three runs, p50 / p95 / max | 131 / 176 / 212, 142 / 191 / 346 and 144 / 183 / 241 ms |

Counted over **all** 217 scenes it is 1,618 of 8,774 (18%), and was 1,637 of 8,827
(19%) on 2026-12-25. The 16% above leaves out one dense scene that the first run did
not have, with 273 of its 322 groups only in the key.

Airflow's graph is 38% larger than before. Its Architecture view opened in 1.65 s on
one run, against 0.92 s on one run of 2026-12-25; Plane went from 0.88 to 0.30 s.
Single runs vary that much, so neither is a finding. Not repeated: the visual matrix
with WebGL, the Canvas interactions, the memory runs, and the other repositories'
interaction timings.

## Not covered

- Only Edge on Windows. No Firefox, Safari, macOS or Linux.
- The visual matrix runs at a device pixel ratio of 1. 1.25, 1.5 and 2 are
  covered by unit tests, and 1.25 by the interaction runs.
- No study with users. K and N are provisional for that reason.

## Runs that were discarded

- Navigation first gave 5 "target not framed" results on Plane. R-10 had traced
  the same result to the script: Edge stops drawing a covered window, and the
  script read the frame before the move. With the flags R-10 recommended, and
  the check unchanged, 0 of 194 steps fail.
- One error scenario read the toolbar too early while a build was using the
  processor. It passed when repeated without that load.
- The first visual matrix stopped when the page became hidden, probably because
  the screen turned off. All 12 runs were repeated from the start.
