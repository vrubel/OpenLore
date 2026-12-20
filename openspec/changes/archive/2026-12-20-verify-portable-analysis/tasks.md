## 1. Portable analysis and search

- [x] 1.1 Bind reuse to effective mapper options, file-limit completeness and the OpenSpec input digest.
- [x] 1.2 Certify a clean build at analysis time and identify the actual specification generation.
- [x] 1.3 Preserve outstanding search changes when rebuilding the graph or restarting the watcher.
- [x] 1.4 Check relocation, ignored private text, incomplete analyses, missing embeddings and interrupted publication with real Git worktrees.

## 2. Search freshness and transfer proof diagnostics

- [x] 2.1 Rebuild the text index in `reindex` after a root ignore rule change, and both search tables when the baseline is unknown, with a warning instead of a refusal.
- [x] 2.2 Update analysed files that Git does not report (nested or personal ignore rules, line-ending conversion) in the first reindex.
- [x] 2.3 Accept Git line-ending conversion, reversible filters and materialized submodules in the text proof; reject lossy filters.
- [x] 2.4 Print the path and the obstacle when the transfer proof is not issued.
- [x] 2.5 Keep paths another process adds to the pending marker during a reindex; write fingerprint, source stamps and markers atomically.
- [x] 2.6 Resolve the reindex base without `--end-of-options`.
- [x] 2.7 Specify `source-stamps.json`, `recordsSha256`, `ignoreRulesSha256`, `text-sources.json`, `textInputsSha256` and `textGeneration`.
- [x] 2.8 Skip unreadable files in the reindex text rebuild and in updates of text files outside the graph, with a warning, as a full analysis does.
- [x] 2.9 Write rebuilt text index paths with the native separator, as the other text index writers do.
- [x] 2.10 Say when a Git filter does not reproduce the checked-out file, and that receivers then run local analysis.
- [x] 2.11 Require a path in the proof reason only when the obstacle is a file.
- [x] 2.12 Retry reading a text file skipped as unreadable in the next reindex and name skipped paths in the `skipped` field of `reindex --json`.
- [x] 2.13 Merge release `v2.1.3-ru24` (server graph without SQLite) and give the server graph snapshot the file-hash removal the SQLite store has.
- [x] 2.14 Keep a retried graph source in the graph after a graph-only build, and treat an unreadable directory of a skipped file as the same skip.
