# Verify portable analysis before reuse

## Why

A cache copied to another checkout can match source bytes while missing files due to the analysis limit or using different mapper settings. Search tables may also belong to an older build. A clean working tree at packaging time gives no assurance about local data read during indexing.

## What Changes

- Specify the source selection and independent analysis settings and OpenSpec digest.
- Record a full CLI build's Git commit and the current specification table generation only when the build can be shared.
- Carry unprocessed search changes across graph-only analyses and retry interrupted watcher updates without invalidating an existing semantic index.

## Impact

The analyzer and incremental search publisher gain metadata. Local analysis stays available without Git or a transferable snapshot. A consumer can decline a snapshot independently of local use.
