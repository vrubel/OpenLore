import { DEFAULT_MAX_FILES } from '../../constants.js';
import type { OpenLoreConfig } from '../../types/index.js';

/** Keep the mapper and portable input digest in lockstep across CLI, API and MCP. */
export function analysisInputs(config: OpenLoreConfig | null, options: {
  maxFiles?: number; includePatterns?: string[]; excludePatterns?: string[];
} = {}) {
  const maxFiles = options.maxFiles ?? config?.analysis?.maxFiles ?? DEFAULT_MAX_FILES;
  const includePatterns = [...new Set([...(config?.analysis?.includePatterns ?? []), ...(options.includePatterns ?? [])])];
  const excludePatterns = [...new Set([...(config?.analysis?.excludePatterns ?? []), ...(options.excludePatterns ?? [])])];
  return {
    maxFiles, includePatterns, excludePatterns,
    settings: config ? [config.projectType, config.openspecPath, maxFiles, includePatterns, excludePatterns] : undefined,
  };
}
