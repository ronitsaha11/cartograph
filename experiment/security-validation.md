# Security and privacy validation

Each requirement from the brief is listed below with how it is met, how it was tested, and the result. "Tested" means a request was actually made against a running `cartograph-serve`, by `verify_api.py`, `probe_fixture.py`, curl or the browser.

| Requirement | Implementation | Test | Result |
|---|---|---|---|
| Bind `127.0.0.1` only | `TcpListener::bind(("127.0.0.1", port))` | `Get-NetTCPConnection -State Listen` shows only `127.0.0.1:47820` | PASS |
| Never upload source; nothing to third-party APIs | no outbound code path; ASK not exposed | code reading, and since 2026-12-23 the dependency graph: no HTTP client, TLS library, keychain store or `cartograph-ask` in the server's lockfile, on any target; a test reads the lockfile and fails if one returns | PASS by code and by dependency graph |
| No arbitrary filesystem access | the only file reads are (a) static assets under the canonical `dist-browser` root and (b) `source::excerpt` | `/../Cargo.toml` → 404; `/api/source` with `../../secret.txt` → 404; Rust tests refuse `secret.txt`, `../`, `web/../`, `/etc/passwd` | PASS |
| Validate every requested path | static: reject `..`, empty segments and `\`, then canonicalise and require the root prefix. Source: the file must be cited by the analysis *before* any filesystem call, then canonicalised under the canonical repository root (symlinks resolved), capped at 2 MB and 61 lines. | the above, plus uncited `README.md` → 404 | PASS |
| Restrict operations to the repository and session | repository fixed in argv; no endpoint takes a path to analyse; every lookup carries an `AnalysisId`; stale → 409 | earlier id → 409 `staleSelection` | PASS |
| Protect state-changing operations from cross-origin use | `POST /api/analyze` (the only state change) needs the token in a custom header, which a cross-origin page cannot send without a preflight the server never answers. A foreign `Origin` → 403. | foreign Origin → 403; no token → 401 | PASS |
| DNS rebinding | `Host` must be `127.0.0.1:PORT` or `localhost:PORT` | `Host: evil.example:PORT` → 421 | PASS |
| Local session protection | a per-launch token, 32 bytes from the operating system's random source as 64 hex digits (no fallback: without it the server does not start). Since 2026-12-25 it is never printed or in an address: the link holds a code, made the same way, that the page swaps for the token once | `session_visual.mjs`, in Edge: the used link opens nothing, the address and the browser's history hold no token; a Rust test lets one of 16 simultaneous requests through; no token → 401 | PASS; see M2 below |
| Prevent unauthorised access to source and evidence | every `/api/*` needs the token, the right Host, and an allowed or no Origin | 401 / 421 / 403 as above | PASS |
| No absolute paths or environment variables leak | payloads carry the display name and repository-relative paths; errors from `validate` use `<absolute>` | empty-repository error: `no … files were found under \`<absolute>\``; display name `flagsmith`, not `.` or the full path; no endpoint reads the environment | PASS |
| Clean shutdown | the process holds no persistent state; Ctrl+C or termination ends it | after stop: connection refused, port released; the browser shows "Server unreachable" | PASS, abrupt (limitation 20) |
| Response hardening | CSP `default-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, `no-store`, CORP same-origin | `curl -D -` on an API response and on `/`: all headers present | PASS |
| Request limits | 16 KiB head, 1 KiB body (read and discarded); 10 s per read, 15 s for the whole request, 30 s per write; at most 512 connections at once; invalid or duplicate length, duplicate `Host`, `Origin` or session header, a missing or unknown HTTP version, and `Transfer-Encoding` refused | the independent reviewer's raw-socket probes, then re-probes after the fixes (`$R/output/review-fix-probes.txt`) | PASS |
| No XSS from source or evidence | React renders text nodes only; no `dangerouslySetInnerHTML` in `src/browser/` | grep | PASS |

## Privacy (RULE 011–015, ADR-0005)

- **No source in logs.** The server prints three startup lines, including the link, and nothing per request. A link in a saved log opens nothing once used.
- **Source text leaves the server only** as a bounded excerpt, to the same machine's browser, for a file the analysis cites.
- **No telemetry, no external fonts or CDNs.** The CSP `default-src 'self'` would block them.
- **No AI and no keychain access.**

## Independent review

An independent reviewer, a separate agent that did not write the code, reviewed the whole diff on 2026-11-25. It probed two throwaway servers with raw sockets.

**What it confirmed sound:**
- Host checks: foreign, missing, `LOCALHOST` or `[::1]` → 421.
- Origin checks: foreign or `null` → 403; a cross-site form POST is refused.
- Token checks: none, or a same-length wrong token → 401; the comparison is constant-time.
- Static traversal: about 20 variants (`%2e%2e`, `%5c`, drive letters, UNC paths, the `\\?\` prefix, `%00`, `NUL`/`CON`, trailing dots) → 404.
- `source::excerpt`: uncited, `..`, a different case, a backslash, `%00`, an absolute path → refused; a stale id → 409; extreme line numbers are clamped.
- Malformed heads → 400. With 1,500 idle connections open, status still answered.
- Absolute paths are redacted in failure messages.
- No `dangerouslySetInnerHTML`.

**Its findings, and what was done:**

| # | Finding | Severity | Disposition |
|---|---|---|---|
| 1 | The blast view's affected-node colours were replaced by layer colours | important | **Fixed.** No layer colour in the blast view, and filters never hide a node of the active trace or blast. Seen in the browser (screenshot 12). |
| 2 | A late answer within one analysis could overwrite a newer selection | minor | **Fixed.** A per-kind request counter, and the on-screen analysis id held in a ref. |
| 3 | Nav badges disagreed with what their views highlight | minor | **Fixed.** Badges count the nodes each view highlights. "Class / model" is renamed "Python class"; the Database view highlights tables. The note says the grouping is presentation. |
| 4 | Trace path count silently capped at 200 | minor | **Fixed.** It says "200 or more … this list stops collecting at 200". |
| 5 | Status wording differed from the resolver's definitions | minor | **Fixed.** Reworded from `matching.rs`, including absolute hosts and method mismatch. |
| 6 | Request body not drained; `Content-Length: -5` and chunked bodies accepted | minor, confirmed | **Fixed.** The body is read and discarded; an invalid length, `Transfer-Encoding` or a duplicate length → 400. Re-probed: a 1,000-byte body gives a clean 202; −5, chunked → 400. |
| 7 | A panic in the analysis thread left the status "running" for ever | minor | **Fixed.** `catch_unwind` turns it into a failed analysis; a poisoned lock is recovered. |
| 8 | A failed first analysis showed both the spinner and the failure banner, with fast polling | minor | **Fixed.** No spinner after a failure; slow polling. |
| 9 | A source preview reads the file as it is now, not as analysed | minor | **Recorded** (known limitation 26) |
| 10 | With `--open`, the token is on the browser's command line, which other local users can read on Linux | minor | **Recorded** (known limitation 27) |
| 11 | Token doc said "256-bit" | nit | **Fixed.** Doc and test name then said 64 hex digits and about 128 bits of entropy. Since 2026-12-23 the token is 256 random bits. |
| 12 | `report.rs` claimed to follow `match --json` names | nit | **Fixed.** The doc states the real differences. |
| 13 | Duplicate `Host`: the last one won | nit, confirmed | **Fixed.** A duplicate `Host` → 400 (re-probed). |
| 14 | The callout keyed on cross-language edges | nit | **Fixed.** It keys on frontend-file decisions from the report (new `frontendRequests` with a test). |
| 15 | The class-based-view sentence is the front end's inference | nit | **Fixed.** It is labelled "Interface note" and phrased conditionally. |
| 16 | The trace test compared top-level hops only | nit | **Fixed.** A recursive comparison including `stop`, and an assertion that nesting is exercised. |
| 17 | The new `cartograph-desktop → cartograph-resolver` dependency was undocumented | nit | **Fixed.** Documented in `lib.rs` and ADR-0024. |
| 18 | `analyze_as` built a report and dropped it | nit | **Fixed.** A shared private `run(…, with_report)`; the desktop path composes no report. |

A second independent check of these fixes is recorded in `final-experiment-assessment.md`.

### Second independent check of the fixes

A different agent, which wrote neither the code nor the fixes, verified the fixes. It ran the tests and probed a throwaway server with raw sockets.

- **Confirmed fixed:** 5, 6 (including the drain arithmetic, bodies split across writes, and a truncated body), 7, 8, 11, 12, 13, 15, 16 and 18.
- **Found incomplete, and finished in a third round:**
  - **1:** edge-kind filters could still cut a trace or blast. They no longer apply in those views.
  - **2:** four remaining late-answer paths:
    - repeated "show source" clicks; source requests now have their own counter;
    - clearing the selection did not invalidate in-flight answers;
    - navigating away while a trace or blast was pending;
    - the stale catch-up compared with a captured id, not the on-screen one, and announced a reload even when none happened.
  - **3, 14, 17:** wording and condition residuals.
  - The doc comment on `tracePaths`, orphaned by the fix for 4.
  - `+3` was accepted as a length; the transfer-encoding message was misleading.
  - A recovered poisoned lock is now cleared.

  After the third round: `tsc` clean, vitest 112, both builds, server tests and pedantic clippy clean, desktop browser tests 5/5; re-probed `+3` and `identity` → 400 and a 1,000-byte body → 202; `verify_api.py` 42 PASS, 0 failures.
- **Accepted residuals** (minor, recorded):
  - error responses (400) are not preceded by draining an oversized body, so the client may see a reset after the 400 on a non-loopback-like stack;
  - `Host : x` (a space before the colon) is tolerated;
  - the layer label "Frontend (TS/JS)" also covers `.vue`.

The fixes from this third round were not put through a further independent check. They are small, and each was re-tested as listed above.

## Security review of the server proposed for ADR-0024 (2026-12-23)

A third review, by a separate read-only agent that wrote none of the code. It
covered `cartograph-serve` after the dependency-graph and token changes, by raw
sockets, a hostile repository, and headless Edge from another origin, on
Windows 11. It is a review by an AI agent. It is not a human or third-party
audit, and it accepts nothing: ADR-0024 stays the owner's decision.

**Verdict of the first round: no critical or high finding.** 0 critical, 0 high,
2 medium, 5 low, 8 informational. It found no way for a web page, a DNS-rebinding
page or a process without the token to read repository data, and no way out of the
repository root.

| # | Finding | Severity | Disposition |
|---|---|---|---|
| M1 | A Python file that uses a router and nests thousands of calls makes the parser's router facts grow quadratically: an 18 KB file reached 1.6 GB in about 20 s. A server capped at 600 MB aborted | medium | **Open, residual.** Existing parser code on `main`, shared by every client, not only this server. No data is exposed. Mitigation: analyse only repositories you trust. A fix is on its own branch, `fix/bound-python-router-facts`, and is not part of this tree: nested calls share one list of names instead of copying it |
| M2 | With `--open` the token is on a process command line; on a shared Linux host another user may read it | medium | **Reduced on 2026-12-25; not yet reviewed.** The command line now holds a code that works once, not the token. Left over: another user who reads it before the page uses it, usually within a second, gets the session, and the page then says the link was used. Mitigation: on a shared machine, start without `--open` |
| L1 | A directory chain about 700 deep overflows the discovery thread's stack on Windows and ends the server | low | **Open, residual.** Existing engine code. Mitigation as M1. A fix is on its own branch, `fix/stack-safe-discovery`, and is not part of this tree: the walk no longer recurses |
| L2 | A failed thread start ended the whole server | low | **Fixed.** The connection is closed instead, and at most 512 are served at once |
| L3 | No deadline for a whole request, no write timeout, no connection cap | low | **Fixed.** 15 s, 30 s and 512 |
| L4 | The default assets folder is a path on the machine that built the binary | low | **Fixed on 2026-12-25; not yet reviewed.** The interface is built into the program. `package.py` checks the packaged copy in an empty folder |
| L5 | No size limit on files that are analysed | low | **Open, residual.** Existing engine code. Mitigation as M1 |
| I1 | A head slightly over 16 KiB was accepted | info | **Fixed** |
| I2 | `%+f` was decoded as a byte | info | **Fixed** |
| I3 | Repeated `Origin` or session headers and a missing HTTP version were accepted | info | **Fixed**, refused with 400. A space before a header's colon is still tolerated |
| I4 | An absolute path to a file in the assets folder was served | info | **Fixed.** `:` is refused in a static path |
| I5 | A code comment said the token leaves the browser's history; the browser's history database keeps the first address | info | **Fixed on 2026-12-25; not yet reviewed.** The history keeps the used link, which opens nothing |
| I6 | A source preview checks the path and then opens it. No leak in 17,052 requests during 5,204 swaps | info | **Accepted.** It needs write access to the repository |
| I7 | Build paths are in the binary | info | **Fixed for packages on 2026-12-25; not yet reviewed.** `package.py` trims them from the Rust and C code and fails if one is left. An ordinary `cargo build` still has them |
| I8 | Documents still described the old token and dependency graph | info | **Fixed** |

**Not tested by the review:** Linux and macOS (the statements about them are
reasoned), a second real user account, file symlinks, a real failure of the
random source, Firefox and Safari, a live DNS-rebinding setup, vulnerability
advisories, and the npm dependency tree.

### Re-check of the fixes

The same reviewer probed the fixed server, whose `main.rs` has SHA-256
`1ed4f75bf22da4e52e3d777f67c65dcb2b2650766a42849de8f9ae259144d036`. **Verdict: no
open critical or high finding.** L2, L3 and I1 to I5 are fixed; the write timeout
is in the code but could not be provoked on Windows. It agreed that no residual
risk above must block, and raised two new points, neither blocking:

| # | Finding | Severity | Disposition |
|---|---|---|---|
| N1 | The connection limit makes a temporary lockout cheap: 512 idle local connections, renewed about every 10 s, shut the user out while they last. On Linux a slow reader may hold a place longer, because the 30 s applies to each write | low | **Accepted trade.** Before, a flood could end the server and lose the session. It needs code already running on the machine, and service returns by itself |
| N2 | If the system cannot start a thread for a re-analysis, the status stays "running" until a restart | info | **Fixed on 2026-12-25; not yet reviewed, and not provoked by a test.** It becomes a failed analysis |

It also asked that M1 get an owner and a date. That code is recent: commit
`2fee756`, 2026-12-22.

### Changes since that re-check (2026-12-25)

**The server is no longer the one that was reviewed.** `main.rs` differs from the
hash above, there is a new `build.rs`, and `api.ts` has a new way to open a
session. The changes are those marked in the tables: the link that works once
(M2, I5), the built-in interface (L4), the trimmed paths (I7) and the failed
thread start (N2). The new `POST /api/session` is the one `/api` route that needs
no token, so it is the first thing a reviewer should look at. It is behind the
same `Host` and `Origin` checks, and needs a custom header, which a cross-origin
page cannot send.

No one but their author has reviewed these changes, and no human has reviewed
the server at all.

**Decisions.** The residual risks are recorded with their mitigations. Accepting
them is part of accepting ADR-0024, and only the project owner can do that.
