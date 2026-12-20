# Verify portable analysis before reuse

Локальное изменение форка `vrubel/openlore` для эпика `pdlc-4400-unified-product-store` хранилища OpenSpec продукта `vrubel/pdlc-maestro-spec-store` (`openspec/changes/pdlc-4400-unified-product-store`), карточка Jira PDLC-4400.

## Why

A cache copied to another checkout can match source bytes while missing files due to the analysis limit or using different mapper settings. Search tables may also belong to an older build. A clean working tree at packaging time gives no assurance about local data read during indexing.

## What Changes

- Specify the source selection and independent analysis settings and OpenSpec digest.
- Record a full CLI build's Git commit and the current specification table generation only when the build can be shared.
- Carry unprocessed search changes across graph-only analyses and retry interrupted watcher updates without invalidating an existing semantic index.
- Rebuild search tables in `reindex` when ignore rules change or the search baseline is unknown, and update analysed files Git does not report, instead of refusing.
- Accept Git line-ending conversion, reversible filters and submodules in the transfer proof, and name the obstacle when the proof is not issued.
- Specify the sidecar and proof metadata that consumers verify.

## Impact

The analyzer and incremental search publisher gain metadata. Local analysis stays available without Git or a transferable snapshot. A consumer can decline a snapshot independently of local use.
