#!/bin/sh
# Measure the built CLI without competing Vitest workers. Collect the rest
# of the results even if the latency budget is exceeded.
set -eu
latency=src/cli/commands/hook-latency.integration.test.ts
status=0
npm run test:integration:ci -- "$latency" || status=1
npm run test:integration:ci -- --exclude "$latency" --maxWorkers=4 || status=1
exit "$status"
