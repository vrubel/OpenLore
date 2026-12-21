import type { IndexCapability } from '../../analyzer/index-capabilities.js';

/** Absence is distinct from a successful search with no matches. */
export function missingSearchIndex(): IndexCapability {
  return {
    mode: 'unavailable', backend: null, identity: null,
    reason: { code: 'missing-index', message: 'No saved search index for this table. Run OpenLore analysis to build it.' },
  };
}
