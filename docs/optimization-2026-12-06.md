# TuneFree optimization and invariant review

The goal is to make TuneFree faster and smaller, preserve historical fixes through properties, and prove invariants or find counterexamples. This change improves measured lyric processing and queue recovery, fixes reproduced defects, and adds repeatable checks. It does not achieve a whole-app 100x speedup, a 50% code reduction, conversion of every historical bug, or a proof of the whole program.

The baseline is `e40cb5bc86815bf65781614bb071238296e72aa4` on `tauri`. The working tree was clean before this work. Review and verification continued without subagents after the user's explicit instruction. The user subsequently authorized the v1.1.51 release; its scope is recorded in [the release notes](releases/v1.1.51.md).

| Requested outcome | Observed result | Limit |
| --- | --- | --- |
| 100x faster | 300-line karaoke parsing is 15.1x faster in Node. The browser lyric event-to-DOM update is 7.8x faster. | Neither measures whole-app latency. Frame-wait time did not improve consistently. |
| Delete half the code | After the three follow-up fixes, production files contain 55,794 physical lines instead of 55,700, a net increase of 94 lines. | The data migration adds code. The earlier safe deletions remain, but there is no current net reduction. |
| Every fixed bug becomes a property | 18 property files contain 39 generated properties, three finite exhaustive checks and three fixed regressions. Another generated property checks recommendation IPC compatibility. | The history map is incomplete at individual-bug level. |
| Prove invariants or find counterexamples | Four mathematical models pass Z3. Queue, lyric, filename and frontend identity counterexamples have fixes and regression checks. | Public-suffix and native key counterexamples are now fixed and checked. These remain bounded tests, not a proof of the whole program. |

The initial measurements below are retained as dated evidence. The follow-up section records the final fixes and current checks.

The [raw measurements and hashes](optimization-evidence-2026-12-06.json), [history map](bug-property-map.tsv), and [decision log](optimization-decisions-2026-12-06.tsv) preserve the evidence.

## Follow-up on the three annotated defects

The follow-up fixes CookieJar public-suffix isolation, native recommendation identity collisions and the first-song shuffle regression. Work and review were completed without subagents. The earlier working-tree baseline is retained in the evidence file with source hash `438e5d3f413b28ca8074be73efe3d7a7213a5ced476a3298f05522159729f930`.

CookieJar uses pinned `tldts@7.6.5` with both ICANN and private suffix rules. A cookie for a public suffix is rejected unless that suffix equals the request host, in which case it stays host-only. Valid registrable parent cookies and wildcard exceptions still work. The dependency supplies the bundled list without runtime network calls. The policy follows [RFC 6265 section 5.3](https://www.rfc-editor.org/rfc/rfc6265#section-5.3) and the [tldts private-domain option](https://github.com/remusao/tldts). Future suffix-list changes require a dependency update. The install audit reported zero vulnerabilities.

Native keys escape percent before colon in each identity part. Version 8 derives catalog keys from saved source/ID fields, stages replacements, updates tracks and all five referencing tables and commits the version in the same transaction. Both co-occurrence endpoints are remapped. Independently saved event identity takes precedence over a collided catalog key. Corrected event identities schedule profile and co-occurrence rebuilds; changed keys invalidate derived caches. Complete recommendation snapshots, settings and credentials are retained. Databases with unchanged keys retain caches and avoid table rewrites.

An orphan key with exactly one colon can be recovered unambiguously. An ambiguous orphan without saved identity is preserved in a namespace that cannot equal a canonical key. Existing overwritten metadata cannot be recovered. A later full library sync can reinsert the current favorites and playlists as distinct identities. The [migration reference](../src-tauri/src/recommendation/migrations/README.md) describes this policy.

ShuffleOrder now stores primitive source/ID snapshots. Reconciliation compares them without allocating encoded keys or JSON when identity is unchanged. In-place identity edits, number/string ID equivalence, metadata replacement and array permutations remain covered. A stale array-reference cache would miss edits, so the implementation still scans the queue.

Nine alternating samples compare the saved pre-fix implementation with the final one. Both compile to Vite production modules, return the same results and check all 181,332 timed operations. Final queue/lyric source hash is `e10ce0cf48dae99c44d2e2ba75ef80201bfc3be0bd9e9b7b469c65103d3d864f`.

| 5,000-song shuffle, first song failed | Before median and range, ms | After median and range, ms |
| --- | --- | --- |
| Saved pre-fix implementation | 0.1789, 0.1603 to 0.2050 | 0.0338, 0.0326 to 0.0352 |
| Original Git HEAD | 0.1135, 0.1007 to 0.1535 | 0.0331, 0.0314 to 0.0347 |
| Independent repeat with counters outside timings | 0.2530, 0.2045 to 0.5548 | 0.0483, 0.0424 to 0.0573 |

Each run has nine samples per side. The shared host produced different absolute timings, but every comparison has separated ranges. The removed work is whole-queue key construction and JSON serialization. Instrumentation observed 100 and 200 serialized entries before the fix and zero after it. Identity reads remain 101 and 201 for those sizes, so the remaining validation scan is linear. The change does not claim constant-time lookup.

The production browser check measures click through a failed source resolution, shuffle recovery and the next audio element's real `playing` event. It uses 5,000 songs, deterministic drawn order and locally generated PCM served through Playwright routes. Nine alternating samples measured Git HEAD at 65.2 ms median, 61.6 to 74.2 ms, and the final build at 66.4 ms, 61.6 to 106.9 ms. The ranges overlap. There is no demonstrated end-to-end speedup or regression. The warm helper saving against HEAD is about 0.08 ms, roughly 0.12% of that total. The browser fixture also includes initial order creation, rendering and media startup, so the two measurements cannot be subtracted as identical work. Real provider latency, native WebKit and speaker output are outside this check.

Repeat the follow-up checks with these commands. The baseline directory must contain a built Git HEAD checkout. The saved snapshot comparison uses `followup.preFixCoreSources` from the evidence JSON written to a file.

```sh
BENCH_SAMPLES=9 npm run benchmark:core
BENCH_BASE_SNAPSHOT=/path/to/pre-fix-source.json BENCH_SAMPLES=9 npm run benchmark:core
BENCH_BASELINE_ROOT=/path/to/built/baseline BENCH_SAMPLES=9 node scripts/benchmark-queue-recovery.mjs
```

## Behavior changes

| Area | Reproduced defect or cost | Change and evidence |
| --- | --- | --- |
| Karaoke matching | Every displayed line rebuilt two maps over all word spans. Punctuation-only tokens at line boundaries could disappear. | Build the maps once and retain tokens within their source group. Properties cover exact matching, split and merged rows. |
| Queue recovery | Repeated scans cost quadratic work in the full-cycle stress case. Duplicate identities could return to the same failed position throughout the bounded loop. | Traverse indices once and reconcile shuffle order once. Generated queues include duplicates and arbitrary failure sets. |
| Queue signature | One ID containing `\|qq:` could have the same signature as two songs. | Store an ordered snapshot of source and canonical ID pairs. Metadata-only changes reuse the drawn shuffle order without serializing the queue. |
| Previous song | With no current song, a three-song sequence selected index 1 instead of index 2. | Select the final item, consistent with shuffle behavior. |
| Virtual lists | A retained scroll position after list shrinkage could produce `{start: 94, end: 1}`. | Clamp the start to the item count. Generated tests check bounds and visible-item containment. |
| Download filenames | `CON.mp3` became `_CON.mp3`, then `__CON.mp3` on lookup. Truncation could expose another unsafe tail. | Sanitize in an idempotent order. Cartesian input cases and temporary-filesystem playback/deletion round trips pass. |
| Frontend identity | `{source:'qq', id:'a:b'}` collided with `{source:'qq:a', id:'b'}`. Prefix cache eviction could remove another song. | Escape `%` and `:` in both identity parts. Equality compares canonical source and ID. Ordinary platform keys are unchanged. |
| Recommendation IPC | Review caught that changing `getSongKey` also changed deletion keys sent to a native database still using `source:id`. | Migrate persisted native keys in version 8, then use the same escaped key for full and incremental sync. Shared frontend/Rust fixtures and independent add/remove checks pass. |

The recommendation database now escapes `%` and `:` in both source and canonical ID. Migration version 8 updates stored keys and references atomically. Ordinary platform keys stay unchanged. Tests use temporary databases; no real user database was migrated during development.

## Initial performance measurements

Both sides use Vite production builds and the same fixtures and installed dependencies. The core script compiles baseline sources directly from Git. It records candidate sources and hashes, checks every output, and excludes compilation, fixture construction, assertions and counters from timings.

Core measurements ran on an Apple M5 Max with 18 available cores and Node 26.13.0. Seven samples alternate baseline and candidate after warmup. The host was shared with other applications, with load averages around 10 to 11. No unrelated processes were stopped. There were 141,036 checked timed operations and zero output failures.

| Core operation | Baseline median, range, ms | Candidate median, range, ms | Result |
| --- | --- | --- | --- |
| Parse 300 karaoke lines, 1,800 words | 25.974, 24.572 to 27.658 | 1.716, 1.512 to 2.224 | 15.1x faster |
| Parse 100 karaoke lines | 3.745, 3.502 to 6.149 | 0.755, 0.499 to 0.854 | 5.0x faster |
| Parse 300 translation lines | 1.295, 1.219 to 2.044 | 0.892, 0.803 to 1.088 | 1.45x faster |
| Parse 100 translation lines | 0.323, 0.307 to 0.467 | 0.293, 0.267 to 0.361 | Ranges overlap |
| Sequence recovery near end of 5,000 songs, four failures | 0.442, 0.431 to 0.471 | 0.076, 0.060 to 0.087 | 5.84x faster |
| Shuffle recovery near end of 5,000 songs, four failures | 0.741, 0.686 to 0.818 | 0.194, 0.185 to 0.203 | 3.82x faster |
| Sequence recovery at first song, one failure | 0.000092, 0.000063 to 0.000118 | 0.000093, 0.000072 to 0.000165 | Ranges overlap |
| Shuffle recovery at first song, one failure | 0.123, 0.096 to 0.148 | 0.197, 0.157 to 0.249 | Slower by 0.075 ms at the median |

The last case pays for the collision-free queue signature and canonical identity encoding without benefiting from avoided repeated scans. This was the pre-follow-up regression. The identity snapshot change described above removes it without assuming queue immutability.

The direct all-failed stress case improves by 355x in sequence mode and 2,538x in shuffle mode. Those numbers are not product speedups. Normal recovery stops before five distinct failures and never reaches the 5,000-failure fixture.

An instrumented run explains the lyric improvement. At 300 lines, map constructions drop from 602 to 4 and inserted entries drop from 1,080,000 to 3,600. Doubling the queue stress input from 100 to 200 items changes baseline identity reads from 10,200 to 40,400 in sequence mode, while candidate reads change from 102 to 202. This supports quadratic-to-linear traversal for that function.

A separate CPU profile, excluded from reported timings, maps hot samples to `getQueueSignature`, `getShuffleStepIndex`, `getSongKey` and `attachExactKaraokeText`. After removing repeated map construction, parsing words and the document still take time. Remaining parsing and React work prevent extrapolating the operation-count reduction to a 100x application speedup.

The browser experiment loads the production desktop-lyric entry in Chromium 159.0.8154.6. A fixture supplies IPC events. Every iteration changes the first displayed word, observes its DOM mutation, checks all displayed words, then waits two animation frames. Nine samples alternate both builds after warmup. External network requests are replaced with empty fixtures. There were no page errors or incorrect displayed words.

| Browser operation, 300 lines | Baseline median, range, ms | Candidate median, range, ms | Result |
| --- | --- | --- | --- |
| Event to observed DOM commit | 21.1, 20.1 to 23.1 | 2.7, 2.3 to 2.8 | 7.8x faster |
| CDP script time | 20.619, 19.803 to 22.809 | 2.215, 1.999 to 2.471 | Less script execution |
| CDP task time | 22.892, 22.154 to 27.123 | 4.587, 4.248 to 5.220 | Less browser task work |
| Event through two animation frames | 28.7, 28.3 to 29.4 | 29.7, 28.8 to 30.2 | Ranges overlap, no speedup claim |

For 100 lines, DOM-commit medians are 4.3 and 1.8 ms, but ranges overlap. Earlier measurements through two animation frames varied substantially. The DOM observer was added to distinguish actual work from frame scheduling. These results do not measure physical paint, native IPC, WebKit performance, network resolution, or time to audible playback.

## Deletion accounting

Removed unused API facade exports, two icon exports, unused types, and the parallel `normalizeLyrics`, `toLegacyParsedLyrics` and `mergeTranslatedLyrics` APIs. Existing lyric behavior checks were migrated to the production `parseLyrics(mergeLyricTracks(bundle))` path before deletion. The 52 focused checks passed after that migration.

The conservative import analysis found every one of the 245 TypeScript modules in its production candidate set reachable. Reachability does not prove every export useful, but it provides no basis for deleting half the application. Test-only provider helpers remain where retiring their fixtures needs further analysis.

The census counts physical lines, including comments, blanks and inline Rust tests. Dedicated tests, generated files, vendor code, lockfiles and documentation are separate categories. The initial change reduced production source from 55,700 to 55,633 lines. The follow-up migration and fixes bring it to 55,794, a net increase of 94 lines over Git HEAD. Tests, proofs and measurement tools also add lines. None of these counts supports a 50% deletion claim.

## Properties and historical coverage

The current dedicated suite contains 39 fast-check properties, three finite exhaustive checks and three fixed regressions across 18 files. Generated tests use seed `20261206` and 300 runs by default. Final stress verification used seed `426712` and 1,500 runs per generated property. `PROPERTY_SEED`, `PROPERTY_RUNS` and `PROPERTY_PATH` support replay. Invalid run counts fail instead of allowing vacuous success.

Generators cover queue permutations and duplicate identities, shuffle stability, cache LRU and TTL commands, pagination idempotence, lyric timing formats and offsets, punctuation conservation, URL signing and proxy normalization, circuit cooldown isolation, account cancellation, failed persistence, geometry and release metadata. GD protocol tests compare MD5 with Node's independent implementation and exercise the complete autosource POST path with Unicode and reserved URL characters.

The recovery test covers 270 input classes, then follows each to its terminal state. The release test evaluates the actual workflow conditions over 512 signing combinations and 32 upload combinations for each of LF and CRLF checkouts. These finite checks do not run GitHub's scheduler or prove asynchronous audio behavior.

One additional generated React test checks that recommendation full sync and subsequent membership deltas use the same native database key. It lives in `RecommendationSyncBridge.test.tsx` and runs in the full suite, outside the filename-filtered property command.

The history census covers 181 non-merge commits out of 189 reachable commits at the baseline. It conservatively flags 128 bug-bearing candidates. Of these, 103 have domain-property candidates and 25 remain unconverted. The other 53 commits have no bug claim identified in their subject or are version/artifact changes. That classification does not prove absence of bugs.

`history:check` checks the exact commit census and referenced file existence. It does not certify that a property fails on every historical broken implementation. Large releases contain multiple fixes. A property sharing a domain is not coverage of every fix in that commit. Remaining work includes decomposition of those releases, native lifecycle and configuration properties, cross-platform build cases, provider compatibility and removed or superseded protocols.

## Formal model scope and counterexamples

Z3 5.3.3 returns `unsat` for each negated invariant in `scripts/proofs/core-invariants.smt2`.

| Model | Assumptions | Claim |
| --- | --- | --- |
| Virtual window | Nonnegative integer count and overscan, finite ordered scroll coordinates, positive stride, exact arithmetic | `0 <= start <= end <= count` |
| Queue index | Positive queue size, cursor between -1 and n-1, step between 1 and n | Every index stays within the queue |
| Queue cycle | Same bounds and two distinct step offsets | One cycle never repeats an index, so it covers all indices |
| Recovery progress | Stages ranked 0 to 5, valid trigger and quality equivalence classes | Every nonterminal transition advances and stage 5 remains terminal |

These are handwritten mathematical models. They are not mechanically extracted from TypeScript or Rust and do not establish source equivalence. Source hashes and bounded implementation tests provide traceability only. JavaScript numeric precision, native effects, external services, browser rendering, and concurrent application state are outside the proofs. The real recovery hook can reset its stage to refresh another failed URL, so the pure-state-machine proof does not prove termination of the full hook.

`invariants:check` now asserts that a response from `login.example.com` cannot store `Domain=com` and send that cookie to `unrelated.com`. The original minimal generated counterexample was tenant `a` with suffix `com`. The follow-up tests also cover private suffixes, wildcard rules, exceptions, host-only cookies, IP addresses and ASCII IDN suffixes.

The native counterexample `{source:'qq', id:'a:b'}` versus `{source:'qq:a', id:'b'}` now produces `qq:a%3Ab` and `qq%3Aa:b`. The literal ID `a%3Ab` becomes `a%253Ab`. Shared fixtures validate both languages; an 81-pair finite catalog test checks that identity and metadata survive storage. Historical metadata already overwritten by the legacy collision cannot be reconstructed from that database alone.

## Release timestamp regression

The macOS release gate found a mismatch between a completed recommendation and its restored cache timestamp. The database and in-memory job each sampled the clock, producing a 1 ms difference. A regression test holds the publication lock until the result is persisted and the clock advances; it failed before the fix and passes afterward. Storage now returns the timestamp it wrote, and the completed job reuses it. The separate job-state update timestamp still records publication time. Database failure continues to return the current result without claiming that it was cached.

## Verification record

| Check | Result |
| --- | --- |
| Baseline frontend | 153 files, 1,333 tests passed |
| Final frontend coverage | 171 files, 1,380 tests passed; lines 100%, branches 92.34% |
| Generated properties and exhaustive checks | 18 files, 45 checks passed with seed 426712 and 1,500 generated runs |
| TypeScript, strict indexed-access config, oxlint | Passed |
| Architecture, IPC and vendor checks | Passed, including 50 commands and 15 IPC data structures |
| Production Chromium end-to-end | 32 passed on isolated port 3117 |
| Rust formatting and clippy with warnings denied | Passed |
| Rust tests with ignored tests enabled | 452 passed, 0 ignored |
| Optimized macOS native build | Passed |
| Native smoke in a temporary app-data directory | Main UI mounted, IPC readiness confirmed and local HTTP service healthy |
| Diff whitespace check | Passed |

Coverage instrumentation reports line execution, not correctness. The final macOS build embeds the changed frontend. Windows and Linux native GUI behavior was not exercised here. Chromium tests emulate Windows and macOS window layout, not those native window managers. The existing service on port 3101 was left running.

These commands repeat the checks. The browser benchmark requires a separately built exact baseline checkout or Git archive and an installed Playwright browser. The invariant check requires `z3` on PATH, installed here through Homebrew.

```sh
npm run typecheck
npm run lint
npm run architecture:check
npm run test:coverage
PROPERTY_SEED=426712 PROPERTY_RUNS=1500 npm run test:properties
npm run invariants:check
npm run history:check
BENCH_SAMPLES=7 npm run benchmark:core
BENCH_BASELINE_ROOT=/path/to/built/baseline BENCH_SAMPLES=9 node scripts/benchmark-lyric-window.mjs
python3 scripts/source-census.py /tmp/baseline-census.json e40cb5bc86815bf65781614bb071238296e72aa4
python3 scripts/source-census.py /tmp/candidate-census.json WORKTREE
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --all-targets --all-features -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --locked --test app_tests -- --include-ignored
npx tauri build --no-bundle
npm run smoke
```

For the current host, the end-to-end run used `npx playwright test --config /tmp/tunefree-poteto-playwright.config.mjs`. That temporary configuration changes the preview port to 3117 because 3101 is already in use.

## Solo review and decisions

Review traced identity consumers across TypeScript and Rust, checked removed exports and production parser callers, inspected property oracles, and checked raw measurements against summary claims. The audit log's evidence paths and relevant current-chat transcript entries were checked. No cross-model review was performed, as requested by the user.

The solo comment review retained public contracts and explanations of legacy persisted data and SQLite key conflicts. The obsolete frontend comment requiring legacy native keys was removed with the caller migration. No suppressions, restored comments, unverified outside-rule claims or unenforced constraints were added.

The following poteto principles changed concrete decisions.

- **Explain the Number** kept unreachable stress results separate, reported the shuffle regression, and replaced a noisy frame-wait claim with an observed DOM-commit measurement.
- **Boundary Discipline** applies the ICANN and private suffix policy when network cookies enter the jar. Shared key fixtures check the frontend/native boundary after migration.
- **Build the Lever** produced repeatable benchmark, source census, history and Z3 checks.
- **Laziness Protocol** limited deletions to demonstrated redundancy.
- **Test Behavior, Not Implementation** used independent oracles, actual parser output, filesystem round trips and DOM updates.
- **Migrate Callers Then Delete Legacy APIs** moved lyric tests to the production API before removing unused wrappers.
- **Prove It Works** required production browser tests and a fresh native artifact smoke test.
- **Foundational Thinking** treated song identity as the source and canonical ID pair before choosing an encoding.
- **Make Operations Idempotent** requires both filename normalization and the version 8 migration to preserve the same result across retries. Injected failures check whole-transaction rollback.
- **Fix Root Causes** corrected traversal and punctuation ownership at their defining functions.
- **Separate Before Serializing Shared State** used an independent preview port and temporary native app data.
- **Sequence Work into Verifiable Units** required reproduced failures and focused checks before integrated verification.
- **Never Block on the Human** kept reversible local validation moving without requesting repeated permission.

The three annotated defects are fixed in the v1.1.51 release source. The four original broad targets remain unachieved. Historical coverage is partial, formal proofs cover models, and Windows/Linux native behavior remains untested.

The first v1.1.51 Actions attempt found that the new workflow property parser assumed LF line endings. A local CRLF reproduction failed before normalization. The parser now checks both LF and CRLF; the full local suite passes 1,380 tests. The failed attempt published no assets.
