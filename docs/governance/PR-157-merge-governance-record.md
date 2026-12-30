# Governance record: pull request #157

**Recorded:** 2026-12-23. **Decision:** the project owner retains the merge and
ratifies it after the fact, as of 2026-12-23.

This record exists because #157 was merged while its own description still said
not to merge it. It states what happened, what the owner has since decided, and
what that decision does not cover. The pull request itself has not been edited.

## The pull request

| Fact | Value |
|---|---|
| Pull request | [#157](https://github.com/Rexy-5097/cartograph/pull/157), "feat: add aggregate architecture overview API" |
| Opened | 2026-12-14 14:59:08 UTC, by `Basant-creator` (collaborator) |
| Merged | 2026-12-14 16:08:30 UTC, by the same account |
| Head | `feat/aggregate-overview-engine-v2` at `d12f6d11b9ad34495cf8f3d8e3186010bf52c65f` |
| Base | `main` at `aaeb37b89f908931cccc0174fa447625fe4b5cae` |
| Merge commit | `10012c9d9e436220688f1abee490002220e3d7d9` |
| Commits | `c9711d3ecc1546a955badbfceaad2aea8f60b691`, `d12f6d11b9ad34495cf8f3d8e3186010bf52c65f` (a merge of `main`) |
| Size | 36 files, +20,464 / −110: the R-1 to R-6 engine, desktop API and experimental server routes |
| Predecessor | #138, a draft, closed unmerged 2026-12-14 14:59:14 UTC, six seconds after #157 opened |

## The restriction it carried

The description contains this block, quoted exactly:

> **ADR status and merge restriction**
> - **ADR-0024 remains Proposed.**
> - **ADR-0025 remains Proposed.**
> - This R-6 implementation PR **does not accept either ADR**, and changes neither.
> - **Do not merge** until the repository owner has accepted both ADRs in separate decisions.
> - This PR stays a Draft until then.

## What happened

- **The restriction was in place at the merge.** GitHub records no edit to the
  description at any time.
- **Neither condition had been met.** On 2026-12-14 both ADRs were Proposed, and
  ADR-0025 was not yet in the repository.
- **It was not a draft,** although the description says it would stay one.
- **GitHub records no approval.** There are no reviews and no comments. A review
  was requested from the owner's account (`Rexy-5097`) when the pull request
  opened, and none was submitted before the merge.
- **The checks passed.** Every CI check succeeded except the site deployment,
  which is skipped on pull requests. CI does not run the tests of
  `experiment/browser-explorer/server`, which this pull request changed.

GitHub shows who merged and when. It does not show why, and this record does not
guess.

## The owner's decision of 2026-12-23

The project owner **retains** the merged code on `main` and **ratifies** the
merge. The merge commit is not reverted.

**Ratification is not prior approval.** The owner's decision was made on
2026-12-23, nine days after the merge. It accepts the result; it does not mean
that approval was given or recorded on 2026-12-14, and nobody should cite it that
way.

**What it does not establish:**

- **ADR-0024 is not accepted by it.** That ADR has its own conditions and its
  own status.
- **ADR-0025 is not accepted by it.** The owner accepted
  [ADR-0025](../adr/ADR-0025-aggregate-architecture-overview.md) on the same day
  in a separate decision.
- **It is not a security review,** of this pull request or of the server.
- **It sets no precedent.** A merge restriction in a pull request still binds
  until the person it names lifts it.
