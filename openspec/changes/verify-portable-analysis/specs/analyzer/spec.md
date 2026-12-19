## MODIFIED Requirements

### Requirement: Portable full analysis

OpenLore SHALL store dependency graph file IDs relative to the repository with `/` separators and resolve them against the receiving checkout when loading the graph.

For `sha256-path-content-v1`, the analyzer SHALL hash the UTF-8 algorithm name followed by LF, then one compact JSON `[relativePath, sha256OfRawBytes]` record followed by LF per selected source file. Both hashes use SHA-256 with lowercase hexadecimal output. Paths use `/` and sort by UTF-16 code unit. The selection includes `.php`, `.html` and `.htm` and excludes OpenLore-managed directories. The full Git commit, when available, is recorded separately in `fingerprint.json` as the initial revision for incremental updates.

The source walk SHALL include regular files with extensions `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.swift`, `.cpp`, `.cc`, `.cxx`, `.c`, `.h`, `.hpp`, `.cs`, `.php` and case-insensitive `.html` or `.htm`. It SHALL skip directories named `.git`, `node_modules`, `dist`, `build`, `.next`, `coverage`, `.cache`, `__pycache__`, `.venv`, `venv`, `target`, `.dart_tool`, `.pub-cache` or starting with `.openlore`. The walk does not follow symbolic links. An unreadable subtree may be skipped if Git confirms that it is ignored. A literal backslash in a POSIX filename remains part of that name.

For a complete configured build, `inputsSha256` SHALL be the lowercase SHA-256 of compact UTF-8 JSON `[projectType, openspecPath, maxFiles, includePatterns, excludePatterns]` followed by LF, then compact JSON `[relativePath, sha256OfRawBytes]` followed by LF for each regular file below `openspec/decisions` and `openspec/specs`. Traverse depth first in ascending UTF-16 code-unit order within each directory. The cap defaults to 100000. Pattern lists start with configuration entries, followed by invocation overrides, deduplicated in first-seen order. A missing project type or path is encoded as null. This digest is independent of the source fingerprint.

A build reaching the file cap SHALL record `truncated: true` when fingerprint metadata is available and SHALL miss the full-analysis cache. The CLI SHALL publish `cleanBuildCommit` only for a complete analysis with consistent input metadata, clean Git checks before and after indexing at the same commit, and successful search publication. Checks include ignored paths outside local OpenLore storage. `specGeneration` SHALL match the current specification descriptor or be null when no sections are available. A later change to the graph or search tables must not certify previously unverified contents by reusing a cache.

`fingerprint.json` SHALL carry `recordsSha256`, the lowercase SHA-256 of the exact bytes of `source-stamps.json`. That file holds compact JSON `{"sourceStamps": [...], "dirty": [...]}`: each stamp is the base64 SHA-256 of one source fingerprint record line including its LF, and `dirty` lists the paths Git reported as changed when the analysis was written. A sidecar whose digest differs SHALL be treated as missing. `ignoreRulesSha256` SHALL be the lowercase SHA-256 of compact JSON `[name, content]` for `.gitignore` and then `.openlore-ignore` at the repository root, without separators, where `content` is the file text or null when the file is absent.

With `cleanBuildCommit` the CLI SHALL also publish `textGeneration`, the generation of the published text-line index, and `textInputsSha256`, and SHALL write `text-sources.json`, a compact JSON array of the relative names of all text-indexed files sorted by UTF-16 code unit. `textInputsSha256` SHALL be the lowercase SHA-256 of compact JSON `[name, sha256OfBytes]` followed by LF for each such name in that order, with `"over-limit"` in place of the hash for a file skipped by the text size limit. Each text-indexed file SHALL be part of the commit tree, including materialized submodules at the commit their parent records. Its bytes SHALL equal the committed blob, differ from it only by CR before LF, or be turned into the blob by the Git clean filter for that path while checking the blob out reproduces exactly these bytes. A file marked assume-unchanged or skip-worktree SHALL be present and match the commit. When any condition fails the analysis SHALL still succeed and print `Index transfer proof not issued: <reason>. Local search is unaffected.` When the obstacle is a file, the reason SHALL name that one path and the obstacle; an obstacle of the whole build, such as a failed Git command, a moved HEAD, an unpublished index, the file limit or source files the fingerprint could not read, is named without a path. When the Git clean filter turns a file into its blob but checking the blob out does not reproduce the file, the reason SHALL say that the Git filter for that path does not reproduce the checked-out file, that a local edit hidden by the filter or varying filter output can cause it, and that if a fresh clone reports the same, the repository cannot certify a transfer and receivers run local analysis.

`openlore reindex` SHALL keep search current instead of refusing when its baseline is unclear. When the root ignore rule digest differs from the one the text index was built with, or an index without that digest sees a root ignore file in the Git delta, it SHALL rebuild the text index from a new walk and report a warning. When a graph-only build left the search baseline unknown, it SHALL rebuild both search tables from the current graph and files. When reindex rebuilds the text index or updates a text file outside the graph, a file it cannot read SHALL get no lines, as in a full analysis, and a warning SHALL name its path. The JSON result SHALL list such files in `skipped`, and `reindex-pending.json` SHALL keep them so that the next reindex reads them again, even if Git does not report them, until a full analysis publishes the text index. Every writer of the text index SHALL store a file under the walker's relative path with the native separator, as the full analysis does. Until a reindex applies a delta after an analysis, reindex SHALL also update files the analysis walked whose bytes no longer match their source stamp although Git does not report them, such as files converted by line-ending settings or ignored by nested or personal Git rules. Paths another process adds to `reindex-pending.json` during a reindex SHALL remain pending afterwards. The saved base SHALL resolve with Git releases that lack `--end-of-options`; a reference starting with `-` does not resolve.

#### Scenario: Relocate a matching full build
- **GIVEN** A complete trusted analysis and identical source paths and bytes in a fresh clone
- **WHEN** Only the checkout root or file timestamps change
- **THEN** The source fingerprint stays equal and graph references resolve locally

#### Scenario: Rebuild an unverified cache
- **GIVEN** A legacy, missing or unreadable fingerprint, a null hash or an edit to a selected source preserving size and timestamp
- **WHEN** The caller checks whether to reuse a full analysis
- **THEN** The cache check fails and a normal analysis can rebuild it regardless of cache age

#### Scenario: Retry a partial incremental update
- **GIVEN** `openlore reindex` records affected paths in `reindex-pending.json` before applying a delta
- **WHEN** An update fails after changing one index
- **THEN** The next attempt revisits those paths even if the edits were reverted
- **AND** A successful update with a Git HEAD advances `reindex-state.json` and clears the pending marker
- **AND** An incremental or pending marker tied to the current full analysis prevents reuse of its repository summaries until a new full analysis supersedes it

#### Scenario: Change analysis settings or remove a cap
- **GIVEN** A copied cache with different mapper options, modified OpenSpec inputs or an analysis that stopped at its cap
- **WHEN** A configured caller requests analysis without force
- **THEN** The analyzer rebuilds instead of returning the incomplete or incompatible result

#### Scenario: Keep private working files local
- **GIVEN** The text index saw a file excluded by a personal Git ignore rule
- **WHEN** The file is removed after indexing
- **THEN** No clean-build proof exists for the index containing its text
- **AND** A clean full build can issue a new proof

#### Scenario: Skip an obsolete specification generation
- **GIVEN** The previous build indexed a specification and the current one has no parsable sections
- **WHEN** A clean full build completes
- **THEN** The proof records a null specification generation even if local files from the old generation remain

#### Scenario: Catch search up with a graph-only build
- **GIVEN** A source edit and an older search generation
- **WHEN** An API call rebuilds the graph without publishing search
- **THEN** The next reindex revisits the affected paths and publishes their text and symbols

#### Scenario: Recover from a watcher without embeddings
- **GIVEN** A semantic index and a watcher with no embedder
- **WHEN** A new symbol is added
- **THEN** The existing semantic generation is retained and the change stays pending
- **AND** A later reindex with the configured embedder updates the affected file

#### Scenario: Rebuild text search after an ignore rule change
- **GIVEN** A text index built while a root `.gitignore` or `.openlore-ignore` hid an unchanged README
- **WHEN** The rule is removed and `openlore reindex` runs
- **THEN** The text index is rebuilt from a new walk and finds the README
- **AND** The JSON result lists `rebuilt` with a warning instead of an error

#### Scenario: Update a file Git does not report
- **GIVEN** An analysed source file ignored by a nested `.gitignore` or `.git/info/exclude`, or checked out with different line endings
- **WHEN** Its bytes change after the analysis and the next reindex runs
- **THEN** The reindex updates that file instead of reporting the index as up to date or refusing

#### Scenario: Certify a checkout normalized by Git
- **GIVEN** A clean checkout whose text files differ from their blobs only by line-ending conversion or a reversible filter, or that contains a materialized submodule at its recorded commit
- **WHEN** A full CLI build completes
- **THEN** The build publishes `cleanBuildCommit` and `textInputsSha256`

#### Scenario: Name the obstacle to a transfer proof
- **GIVEN** An untracked text file, a lossy Git filter or a submodule at another commit
- **WHEN** A full CLI build completes
- **THEN** Local search is published without `cleanBuildCommit`
- **AND** The output names the path and the obstacle

#### Scenario: Explain a Git filter that does not reproduce a clean checkout
- **GIVEN** A fresh clone whose Git filter maps a text file to its blob but checks the blob out with different bytes each time
- **WHEN** A full CLI build completes
- **THEN** Local search is published without `cleanBuildCommit`
- **AND** The output names the path, says that the Git filter does not reproduce the checked-out file and that receivers run local analysis

#### Scenario: Skip an unreadable file during reindex
- **GIVEN** A file outside the graph that the walker lists but the user cannot read, and a reindex that rebuilds the text index or updates that file
- **WHEN** `openlore reindex` runs
- **THEN** The reindex succeeds without lines for that file and warns with its path
- **AND** The JSON result lists that path in `skipped`
- **AND** Once the file is readable, the next reindex indexes its current lines even if Git ignores the file

#### Scenario: Keep paths a watcher records during reindex
- **GIVEN** A watcher adds a path to `reindex-pending.json` while a reindex runs
- **WHEN** The reindex writes its state
- **THEN** That path stays in `reindex-pending.json` for the next run
