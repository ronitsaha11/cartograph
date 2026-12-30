# ADR-0024 — A browser client served on loopback (experimental)

**Status:** Proposed · 2026-11-25 · updated 2026-12-23 · Not accepted · The
project owner has selected this direction over a Tauri-only one; see
[what acceptance needs](#status-and-what-acceptance-needs) · Evidence: the M18 browser
experiment on branch `experiment/m18-browser-explorer` (`experiment/`).
Would amend [ADR-0005](ADR-0005-local-first-privacy.md) ("no server-side
features in v1") and the deferral of a web server in `ARCHITECTURE.md` §"Deferred
technology". Would sit beside [ADR-0016](ADR-0016-desktop-boundary.md) (desktop
boundary) and [ADR-0020](ADR-0020-mcp-boundary-and-authorization.md) (MCP
boundary, which rejected loopback HTTP *for MCP*).

> **Nothing in this ADR is accepted architecture.** `ARCHITECTURE.md` describes
> the server as experimental and says so. The code lives in an excluded package
> (`experiment/browser-explorer/server`), an additive set of
> `cartograph-desktop` functions, and a separate browser build of the desktop
> front end. If the owner rejects this ADR, those are removed and no accepted
> component changes.
>
> **Direction, 2026-12-23.** The owner chose the browser client (**A**) over
> extending only the Tauri application. Choosing a direction is not accepting
> this ADR.

## Context

Cartograph has three clients of the Rust core: the CLI, the MCP server and
the Tauri desktop application (ADR-0001). The desktop shows the map, edge
evidence and blast radius. It does not show TRACE, refusals (the match
decisions the resolver declined), per-file diagnostics or source.

The M18 experiment asked whether Cartograph's real output on an unfamiliar
repository can be explored in an ordinary browser tab, reusing the desktop
renderer, without a second analysis engine. It was run on Flagsmith (randomly
drawn; 2,755 files, 1,004 nodes, 1,092 edges) and the browser's counts, graph
and evidence were checked against `cartograph --json` for the same commit:
all 21 counts, every node and edge, and 61 sampled evidence records agree
(`experiment/regression-test-results.md`).

Constraints this has to respect, found in the audit
(`experiment/existing-frontend-audit.md`):

1. ADR-0005 / `ARCHITECTURE.md` defer any server; Axum is deferred until a
   cloud component is paid for.
2. ADR-0020 §C weighed and rejected loopback TCP/HTTP for MCP ("no listener
   code, no port convention").
3. ADR-0021 C3: the CLI and the MCP server must stay incapable of network
   egress by their dependency graph. `cartograph-desktop` depends on
   `cartograph-ask` (which holds `ureq` and the keychain stores).
4. The CLI has a test forbidding a `serve` or `ui` subcommand
   (`crates/cartograph-cli/src/main.rs`, the `forbidden` list).
5. RULE 011/013/015: no source leaves the machine, full usefulness offline,
   no source or secrets in logs.

## Decision (proposed)

**A. A separate binary, not a CLI subcommand.** `cartograph-serve` is its own
package. It depends on `cartograph-desktop`, exactly as the Tauri shell does,
and calls only its functions. The CLI is unchanged and keeps its `serve`
prohibition, so ADR-0021 C3 holds for the CLI and MCP. For the experiment the
package is excluded from the workspace (like `desktop/src-tauri`).

**B. The core stays the only analysis.** New read-only functions live in
`cartograph-desktop` and delegate to the core: `report::compose` (counts,
match decisions, diagnostics and node locations from the pipeline's own
`Analysis`), `trace::walk` (`cartograph_graph::trace::trace`, ADR-0019),
`inspect::node` (a node's in and out edges) and `source::excerpt`. The front
end decides presentation only. Its layer grouping by file extension and its
"hide test code" filter by path are labelled as presentation in the UI.
This adds one dependency edge, `cartograph-desktop → cartograph-resolver`, for
the `MatchResult`/`MatchStatus` types of decisions the pipeline already
returns; only accessors and formatting are used, no matching logic. A pipeline re-export would remove the
edge, and is preferable before acceptance.

**C. Loopback with a per-launch session.**
- Bind `127.0.0.1` only. One repository, fixed in argv. No request names a
  path to analyse.
- A per-launch random token is sent in the `X-Cartograph-Session` header on
  every `/api` request. It is never printed or put in an address. The server
  prints a link whose fragment holds a code that works once, and the page swaps
  it for the token (`POST /api/session`). A fragment never reaches a server log
  or a `Referer`. (Until 2026-12-25 the fragment held the token itself.)
- Refuse a foreign `Host` (421, against DNS rebinding) and a foreign `Origin`
  (403). Never answer CORS preflight.
- Strict CSP (`script-src 'self'`, `connect-src 'self'`, `frame-ancestors
  'none'`), `no-store`, `nosniff`, `no-referrer`.

**D. Source only where the analysis cites it.** A source excerpt is served
only for a file that some node or edge of the current analysis cites. The path
is canonicalised and must stay under the canonical repository root, and at
most 61 lines of a file of at most 2 MB are returned.

**E. Ids are scoped to an analysis.** The server allocates the `AnalysisId`
under its lock before an analysis runs. Every lookup carries the id, and a
stale one is refused with 409 `staleSelection`. This removes the id race the
audit found in the Tauri shell, where it is unreachable only because the UI
serialises requests.

**F. ASK is not exposed, and not linked.** No AI endpoint, no opt-in write, no
keychain access. Until 2026-12-23 the binary still *linked* `ureq` and the
keychain stores through `cartograph-desktop`, and this section asked for that to
end before acceptance. **Done:** `cartograph-desktop` has an `ask` feature, on by
default, that holds `cartograph-ask`, `keyring-core` and the platform stores.
The Tauri shell keeps it. The server depends on the crate with
`default-features = false`, so "no egress" holds by dependency graph: its
lockfile went from 197 packages to 67, with no HTTP client, TLS library or
keychain store on any target. A test in the server's package reads that lockfile
and fails if one returns.

## Alternatives

- **`cartograph serve` in the CLI.** Rejected: breaks ADR-0021 C3 via
  `cartograph-desktop → cartograph-ask → ureq` and the CLI's own `serve`
  prohibition.
- **Static export (`--html`).** No server, no listener threat. But no
  re-analysis, and every source excerpt would have to be embedded in advance,
  which copies source into a file that can be shared by accident (RULE 011).
  Worth keeping as a later, narrower option.
- **An HTTP framework (Axum, tiny_http).** Rejected for the experiment: the
  dependency policy asks what concrete problem it solves now. The
  standard-library server is about 700 lines. If accepted, a small audited
  server crate should be reconsidered.
- **Only the Tauri app, extended.** Equally possible. The browser build reuses
  the same `GraphView`, `EvidencePanel`, scene builder, search and blast code,
  so the new views could move into Tauri too. The owner chose the browser
  direction on 2026-12-23. The Tauri application stays an accepted client, and
  bringing the overview to it is separate, later work (ADR-0025, R-11).

## Consequences

- A local listener is a new attack surface that Tauri IPC does not have. The
  session token, Host/Origin checks and fixed repository are the mitigations.
  `experiment/security-validation.md` lists what was tested and what was not.
- The token is 32 bytes from the operating system's cryptographic random source
  (`getrandom`), written as 64 hex digits. There is no fallback: if the system
  cannot supply them, the server prints why and exits before it listens. (Until
  2026-12-23 it came from the standard library's `RandomState`.)
- With `--open` the link appears on the command line that opens the browser,
  which other local users can read on some systems. The operating system's
  openers take the address only as an argument. Its code works once, so what is
  left is the moment before the page uses it; whoever is first gets the session,
  and the page then says the link was used. `--help` says so.
- A thread per connection, at most 512 at once; a request must arrive within 15
  seconds, and an unread answer is abandoned. A local process can still occupy
  every connection and make the server unresponsive while it does. It cannot end
  the server or read anything.
- The front end gains an optional `view` prop on `GraphView`, ignored by the
  desktop. Desktop tests and build are unchanged (111 tests pass).
- New maintenance: a second front-end entry (`browser.html`), a second Vite
  config and the server package.

## Status and what acceptance needs

**Proposed.** Acceptance is the project owner's decision, and has not been made.

| Condition | State on 2026-12-23 |
|---|---|
| A decision between **A** and the Tauri alternative | Made: browser |
| The dependency-graph fix in **F** | Done, and pinned by a test |
| A direct OS random source for the token | Done |
| A security review of what is finally proposed | Done by a separate AI agent: no open critical or high finding, two medium findings recorded as residual risks (`experiment/security-validation.md`). It is not a human or third-party audit. **The server has changed since**, on 2026-12-25, and the changes are not reviewed |
| `ARCHITECTURE.md` updated | Done: the server is described as experimental, with its dependency boundary |
| Residual risks documented | Done: `experiment/security-validation.md` |
| The owner accepts those residual risks and this ADR | **Outstanding** |

**Not a condition, still preferable:** a pipeline re-export that removes the
`cartograph-desktop → cartograph-resolver` edge (**B**). It has not been made.

**Distribution.** Since 2026-12-25 the web interface is built into the program,
which no longer looks for a folder of the machine that built it.
`experiment/browser-explorer/package.py` builds a package and checks the packaged
copy in an empty folder. That makes a package possible. It does not decide that
there is one, for which platforms, or in what format.

Merging code is not accepting this ADR. The experiment reached `main` in pull
requests #112 and #157; the second is covered by
[its own governance record](../governance/PR-157-merge-governance-record.md).
