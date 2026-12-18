/**
 * openlore analyze command
 *
 * Runs static analysis on the codebase without LLM involvement.
 * Outputs repository map, dependency graph, and file significance scores.
 */

import { analysisInputs } from '../../core/drift/analysis-inputs.js';
import { Command } from 'commander';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '../../utils/logger.js';
import { fileExists, formatDuration, formatAge, getAnalysisAge, resolvePathArg, displayPathArg } from '../../utils/command-helpers.js';
import { encodeDependencyGraph } from '../../core/analyzer/dependency-graph-io.js';
import {
  ARTIFACT_FINGERPRINT,
  ARTIFACT_DEPENDENCY_GRAPH,
  ARTIFACT_REFACTOR_PRIORITIES,
  ARTIFACT_REPO_STRUCTURE,
  DEFAULT_MAX_FILES,
  DEEP_ANALYSIS_FILE_RATIO,
  MAX_DEEP_ANALYSIS_FILES,
  MAX_VALIDATION_FILES,
  OPENSPEC_DIR,
  OPENSPEC_SPECS_SUBDIR,
  OPENSPEC_DECISIONS_SUBDIR,
  OPENLORE_ANALYSIS_REL_PATH,
  OPENLORE_CONFIG_REL_PATH,
} from '../../constants.js';
import { captureAnalysisFingerprint, isCacheFresh, invalidateBuildProof, writeAnalysisFingerprint } from '../../core/services/mcp-handlers/utils.js';
import { textInputProof } from '../../core/drift/text-inputs.js';
import { cleanBuildCommit, cleanBuildState } from '../../core/drift/index-worktree.js';
import { clearDelta, writeAtomically } from '../../core/drift/reindex-state.js';
import { writeUnderApprovedDir } from '../../core/services/write-target.js';
import type { AnalyzeOptions, OpenLoreConfig } from '../../types/index.js';
import { readOpenLoreConfig } from '../../core/services/config-manager.js';
import { RepositoryMapper, type RepositoryMap } from '../../core/analyzer/repository-mapper.js';
import type { CloneGroup, CloneInstance } from '../../core/analyzer/duplicate-detector.js';
import {
  DependencyGraphBuilder,
  type DependencyGraphResult,
} from '../../core/analyzer/dependency-graph.js';
import {
  AnalysisArtifactGenerator,
  type AnalysisArtifacts,
} from '../../core/analyzer/artifact-generator.js';
import {
  buildArchitectureOverview,
  writeArchitectureMd,
} from '../../core/analyzer/architecture-writer.js';
import { EmbeddingService } from '../../core/analyzer/embedding-service.js';
import { generateCodebaseDigest } from '../../core/analyzer/codebase-digest.js';
import { extractUIComponents } from '../../core/analyzer/ui-component-extractor.js';
import { extractSchemas } from '../../core/analyzer/schema-extractor.js';
import { buildRouteInventory } from '../../core/analyzer/http-route-parser.js';
import { extractMiddleware } from '../../core/analyzer/middleware-extractor.js';
import { extractEnvVars } from '../../core/analyzer/env-extractor.js';
import { generateAiConfigs, AI_TOOL_TARGETS, type AiTool, type AiConfigResult } from '../../core/analyzer/ai-config-generator.js';
import { stringifyArtifact } from '../../core/analyzer/artifact-json.js';
import { attachCallGraphFromStore } from '../../core/services/call-graph-loader.js';

// ============================================================================
// TYPES
// ============================================================================

interface ExtendedAnalyzeOptions extends AnalyzeOptions {
  force?: boolean;
  embed?: boolean;
  reindexSpecs?: boolean;
  aiConfigs?: boolean;
}

interface AnalysisResult {
  repoMap: RepositoryMap;
  depGraph: DependencyGraphResult;
  artifacts: AnalysisArtifacts;
  duration: number;
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Collect multiple values for repeatable options
 */
function collect(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

/**
 * Check if analysis exists and return its age
 */

// ============================================================================
// CORE ANALYSIS FUNCTION
// ============================================================================

/**
 * Create the output directory, failing LOUDLY and by name if it cannot be created.
 *
 * With `--output` finally honouring absolute paths, the target can now sit outside
 * the repository — on a read-only mount, under a directory the user cannot write, or
 * behind a file of the same name. That must stop the run with the path and the reason
 * on screen. The old glue-the-paths behaviour could not fail here at all: it always
 * created a writable directory inside the repository and reported success over the
 * empty one the operator was looking at.
 */
async function ensureOutputDir(outputPath: string): Promise<void> {
  try {
    await mkdir(outputPath, { recursive: true });
  } catch (err) {
    throw new Error(
      `cannot write analysis to ${outputPath}: ${(err as Error).message}. ` +
      `--output takes an absolute path or one relative to the repository root, and the directory must be writable.`
    );
  }
}

/**
 * Run the complete analysis pipeline.
 *
 * `outputPath` ARRIVES APPROVED and must not be trusted for the length of the run.
 * The MCP handler resolves it once through `ensureWriteDir`; this function then
 * writes for minutes, and the approval says nothing about the tree as it is a minute
 * later. That is not theory: deleting `<root>/.openlore` and putting a symlink in its
 * place three seconds after the call started sent every artifact — 8.9 MB of them —
 * outside the granted root, and the tool returned success. Each write below therefore
 * re-derives the directory (`writeUnderApprovedDir`, a pass-through when no
 * perimeter is declared, i.e. on the CLI path); the residual
 * window is a swap between one such check and the write that follows it.
 */
export async function runAnalysis(
  rootPath: string,
  outputPath: string,
  options: {
    maxFiles: number;
    include: string[];
    exclude: string[];
  }
): Promise<AnalysisResult> {
  const startTime = Date.now();

  // Merge config patterns with caller-supplied patterns so all entry points
  // (CLI, MCP, …) automatically respect the project configuration.
  const openloreConfig = await readOpenLoreConfig(rootPath);
  const { settings, includePatterns: mergedInclude, excludePatterns: mergedExclude } = analysisInputs(openloreConfig, {
    maxFiles: options.maxFiles, includePatterns: options.include, excludePatterns: options.exclude,
  });

  // Phase 1: Repository Mapping
  logger.analysis('Scanning directory structure...');
  // Read the basis before replacing any artifacts. A later edit invalidates it.
  const fingerprintHash = await captureAnalysisFingerprint(rootPath, outputPath, settings);

  const mapper = new RepositoryMapper(rootPath, {
    maxFiles: options.maxFiles,
    includePatterns: mergedInclude.length > 0 ? mergedInclude : undefined,
    excludePatterns: mergedExclude.length > 0 ? mergedExclude : undefined,
  });

  const repoMap = await mapper.map();

  logger.info('Files found', repoMap.summary.totalFiles);
  logger.info('Files analyzed', repoMap.summary.analyzedFiles);
  logger.info('Files skipped', repoMap.summary.skippedFiles);
  // The walker simply stops once the cap is reached — in traversal order, with no
  // signal of its own. Silence here reads as "the whole repository was analysed",
  // when in fact everything past the cutoff is missing from every artifact.
  if (repoMap.summary.analyzedFiles >= options.maxFiles) {
    if (fingerprintHash) {
      fingerprintHash.truncated = true;
      delete fingerprintHash.inputsSha256;
    }
    logger.warning(
      `Stopped at the ${options.maxFiles}-file cap: this analysis is a PARTIAL slice, cut off in ` +
      `traversal order, not a view of the whole repository. Raise --max-files (or analysis.maxFiles ` +
      `in the config), or narrow the tree with excludePatterns so the cap is not reached.`
    );
  }
  logger.blank();

  // Phase 2: Dependency Graph
  logger.analysis('Building dependency graph...');

  const graphBuilder = new DependencyGraphBuilder({
    rootDir: rootPath,
  });

  const depGraph = await graphBuilder.build(repoMap.allFiles);

  logger.info('Nodes', depGraph.statistics.nodeCount);
  logger.info('Edges', depGraph.statistics.edgeCount);
  logger.info('Clusters', depGraph.statistics.clusterCount);
  if (depGraph.statistics.cycleCount > 0) {
    logger.warning(`Circular dependencies: ${depGraph.statistics.cycleCount}`);
  }
  logger.blank();

  // Phase 3: Run new enrichment extractors in parallel
  logger.analysis('Extracting UI components, schemas, routes, and env vars...');

  const allFilePaths = repoMap.allFiles.map(f => f.path);

  const [uiComponents, schemas, routeInventory, middleware, envVars] = await Promise.all([
    extractUIComponents(allFilePaths, rootPath),
    extractSchemas(allFilePaths, rootPath),
    buildRouteInventory(allFilePaths, rootPath),
    extractMiddleware(allFilePaths, rootPath),
    extractEnvVars(allFilePaths, rootPath),
  ]);

  // Phase 4: Generate Artifacts
  logger.analysis('Generating analysis artifacts...');

  const artifactGenerator = new AnalysisArtifactGenerator({
    rootDir: rootPath,
    outputDir: outputPath,
    maxDeepAnalysisFiles: Math.min(MAX_DEEP_ANALYSIS_FILES, Math.ceil(repoMap.highValueFiles.length * DEEP_ANALYSIS_FILE_RATIO)),
    maxValidationFiles: MAX_VALIDATION_FILES,
  });

  const artifacts = await artifactGenerator.generateAndSave(repoMap, depGraph, {
    uiComponents,
    schemas,
    routeInventory,
    middleware,
    envVars,
  });

  // Also save the raw dependency graph. Compact, like llm-context.json: it is
  // machine input that grows with the repository, so pretty-printing it only
  // spends characters against the V8 string ceiling.
  //
  // Serialising the large artifacts is silent and, on the repositories that
  // approach the ceiling, slow — and a host that watches for output (PDLC kills a
  // tool after 15 minutes without a line) would otherwise reap the process right
  // before it could report why. Say what is happening first.
  logger.analysis(
    `Writing analysis artifacts (dependency graph: ${depGraph.statistics.nodeCount} nodes, ${depGraph.statistics.edgeCount} edges)...`
  );
  await writeFile(
    writeUnderApprovedDir(outputPath, ARTIFACT_DEPENDENCY_GRAPH),
    stringifyArtifact(encodeDependencyGraph(depGraph, rootPath), ARTIFACT_DEPENDENCY_GRAPH, {
      scale: `${depGraph.statistics.nodeCount} node(s) / ${depGraph.statistics.edgeCount} edge(s)`,
      configPath: join(rootPath, OPENLORE_CONFIG_REL_PATH),
    })
  );

  await writeAnalysisFingerprint(rootPath, outputPath, repoMap.allFiles.length, fingerprintHash);

  const duration = Date.now() - startTime;

  return { repoMap, depGraph, artifacts, duration };
}

// ============================================================================
// COMMAND
// ============================================================================

export const analyzeCommand = new Command('analyze')
  .description('Run static analysis on the codebase (no LLM required)')
  .option(
    '--output <path>',
    'Directory to write analysis results',
    `${OPENLORE_ANALYSIS_REL_PATH}/`
  )
  .option(
    '--max-files <n>',
    `Maximum number of files to analyze (default: analysis.maxFiles from ${OPENLORE_CONFIG_REL_PATH}, else ${DEFAULT_MAX_FILES})`
    // NO commander default: the default has to stay distinguishable from an
    // explicit flag, otherwise analysis.maxFiles in the config can never win.
  )
  .option(
    '--include <glob>',
    'Additional glob patterns to include (repeatable)',
    collect,
    []
  )
  .option(
    '--exclude <glob>',
    'Additional glob patterns to exclude (repeatable)',
    collect,
    []
  )
  .option(
    '--force',
    'Force re-analysis even if recent analysis exists',
    false
  )
  .option(
    '--embed',
    'Build a semantic vector index after analysis (requires EMBED_BASE_URL + EMBED_MODEL)',
    true
  )
  .option(
    '--no-embed',
    'Build a keyword-only (BM25) index instead of semantic embeddings — orient still works, just without semantic search'
  )
  .option(
    '--reindex-specs',
    'Re-index OpenSpec specs into the vector index without re-running full analysis (requires EMBED_BASE_URL + EMBED_MODEL)',
    false
  )
  .option(
    '--ai-configs',
    'Generate AI tool config files (.cursorrules, .clinerules/openlore.md, CLAUDE.md, QWEN.md, GIGACODE.md) if they do not already exist',
    false
  )
  .addHelpText(
    'after',
    `
Examples:
  $ openlore analyze                 Analyze with defaults
  $ openlore analyze --max-files 1000
                                     Analyze more files
  $ openlore analyze --include "*.graphql" --include "*.prisma"
                                     Include additional file types
  $ openlore analyze --exclude "legacy/**"
                                     Exclude specific directories
  $ openlore analyze --output ./my-analysis
                                     Custom output location
  $ openlore analyze --force         Force re-analysis
  $ openlore analyze --no-embed      Build keyword-only (BM25) index, no embeddings
  $ openlore analyze --reindex-specs Re-index specs only (no full re-analysis)

Output files:
  .openlore/analysis/
  ├── repo-structure.json    Repository structure and metadata
  ├── dependency-graph.json  Import/export relationships
  ├── llm-context.json       Optimized context for LLM
  ├── dependencies.mermaid   Visual dependency diagram
  └── SUMMARY.md             Human-readable analysis summary

After analysis, run 'openlore generate' to create OpenSpec files.
`
  )
  .action(async (options: Partial<ExtendedAnalyzeOptions>) => {
    const startTime = Date.now();
    const rootPath = process.cwd();

    // analysis.maxFiles lived in the config but was never read: runAnalysis merges
    // only include/excludePatterns, and commander's own default always won. An
    // operator who set it got a silent no-op. Precedence is now explicit —
    // CLI flag > config > built-in default.
    const configuredMaxFiles = (await readOpenLoreConfig(rootPath))?.analysis?.maxFiles;

    const opts: ExtendedAnalyzeOptions = {
      output: options.output ?? `${OPENLORE_ANALYSIS_REL_PATH}/`,
      maxFiles: typeof options.maxFiles === 'string'
        ? parseInt(options.maxFiles, 10)
        : options.maxFiles ?? configuredMaxFiles ?? DEFAULT_MAX_FILES,
      include: options.include ?? [],
      exclude: options.exclude ?? [],
      force: options.force ?? false,
      embed: options.embed ?? false,
      reindexSpecs: options.reindexSpecs ?? false,
      aiConfigs: options.aiConfigs ?? false,
      quiet: false,
      verbose: false,
      noColor: false,
      config: OPENLORE_CONFIG_REL_PATH,
    };

    if (isNaN(opts.maxFiles) || opts.maxFiles < 1) {
      logger.error('--max-files must be a positive integer');
      process.exitCode = 1;
      return;
    }

    // ONE resolved output directory for the whole command: an absolute --output lands
    // where the operator named it, a relative one counts from the repository root.
    // This used to be `join(rootPath, opts.output)` at two separate call sites, and
    // join GLUES an absolute path onto the root — `--output /tmp/x` wrote into
    // <repo>/tmp/x while every message on screen said /tmp/x and the run reported
    // success. Two truths, one of them printed; now there is one.
    const outputPath = resolvePathArg(rootPath, opts.output);
    // What the operator sees. Relative while the target is inside the repository, so
    // the familiar `.openlore/analysis/…` lines are unchanged; absolute once it is not.
    const outputDisplay = displayPathArg(rootPath, outputPath);
    // Where the GENERATED agent configs point at the digest. Derived from the display
    // path but deliberately NOT the display path: `displayPathArg` speaks the host OS
    // (`path.sep`), and this value is written into CLAUDE.md / QWEN.md / AGENTS.md,
    // where the generator appends a literal `/CODEBASE.md`. On Windows that produced
    // the mixed `@.openlore\analysis/CODEBASE.md` — a reference in two dialects at
    // once. Separators are normalised to `/`, which every consumer of these files
    // understands and which Windows accepts as a path separator too.
    const analysisDirRef = outputDisplay.replace(/[\\/]$/, '').replace(/\\/g, '/');

    try {
      // ========================================================================
      // PHASE 1: VALIDATION
      // ========================================================================
      logger.section('Analyzing Codebase');

      // Check for openlore config
      const openloreConfig = await readOpenLoreConfig(rootPath);
      if (!openloreConfig) {
        logger.error('No openlore configuration found. Run "openlore init" first.');
        process.exitCode = 1;
        return;
      }

      // The index is ALWAYS built (so orient works); opts.embed only controls
      // whether we attempt semantic embeddings. --no-embed → keyword-only BM25.
      const keywordOnly = options.embed === false;

      logger.info('Project', openloreConfig.projectType);
      logger.info('Output', outputDisplay);
      logger.info('Max files', opts.maxFiles);
      if (opts.include.length > 0) {
        logger.info('Include patterns', opts.include.join(', '));
      }
      if (opts.exclude.length > 0) {
        logger.info('Exclude patterns', opts.exclude.join(', '));
      }
      logger.blank();

      // ========================================================================
      // PHASE 1b: --reindex-specs fast path (no full analysis)
      // ========================================================================
      if (opts.reindexSpecs) {
        await ensureOutputDir(outputPath);
        // Same anchor as runEmbedStep: a spec generation published without the
        // analysis fingerprint is refused by the pinned reader (PDLC-2785, D14).
        const { publishedAnalysisFingerprint } = await import('../../core/analyzer/vector-store.js');
        await invalidateBuildProof(outputPath);
        await runSpecIndexing(rootPath, outputPath, openloreConfig, false, publishedAnalysisFingerprint(outputPath));
        return;
      }

      // ========================================================================
      // PHASE 2: CHECK EXISTING ANALYSIS
      // ========================================================================
      const analysisAge = await getAnalysisAge(outputPath);

      // Compare against this output's own source fingerprint, including --output.
      const { settings } = analysisInputs(openloreConfig, {
        maxFiles: opts.maxFiles, includePatterns: opts.include, excludePatterns: opts.exclude,
      });
      const cacheFresh = !opts.force && analysisAge !== null && await isCacheFresh(rootPath, outputPath, settings);
      if (analysisAge !== null && !opts.force) {
        if (cacheFresh) {
          logger.discovery(`Analysis is up to date — source unchanged (${formatAge(analysisAge)})`);
          logger.info('Tip', 'Use --force to re-analyze anyway');
          logger.blank();

          // Show existing analysis stats
          try {
            const repoStructurePath = join(outputPath, ARTIFACT_REPO_STRUCTURE);
            const content = await import('node:fs/promises').then(fs =>
              fs.readFile(repoStructurePath, 'utf-8')
            );
            const repoStructure = JSON.parse(content);

            logger.success('Analysis Summary');
            logger.info('Files analyzed', repoStructure.statistics.analyzedFiles);
            logger.info('Domains detected', repoStructure.domains.map((d: { name: string }) => d.name).join(', ') || 'None');
            logger.info('Architecture', repoStructure.architecture.pattern);
            logger.blank();

            // Always (re)build the search index — incremental, so it only
            // re-embeds changed functions. keywordOnly forces a BM25 index.
            const previousProof = await invalidateBuildProof(outputPath);
            const clean = await cleanBuildState(rootPath);
            const cleanState = !clean.commit || clean.commit === previousProof ? clean : {
              reason: (previousProof ? 'the reused analysis was certified for another commit' : 'the reused analysis was not certified') +
                '; rerun "openlore analyze --force --no-embed"',
            };
            await runEmbedStep(rootPath, outputPath, openloreConfig, opts.force ?? false, null, keywordOnly, cleanState);

            // If --ai-configs is requested, generate them even from cached analysis
            if (opts.aiConfigs) {
              let selectedTools: AiTool[] | undefined;
              if (process.stdin.isTTY) {
                const { checkbox } = await import('@inquirer/prompts');
                const chosen = await checkbox<AiTool>({
                  message: 'Generate config files for which AI assistants?',
                  choices: AI_TOOL_TARGETS.map(t => ({
                    name: t.label,
                    value: t.tool,
                    checked: true,
                  })),
                });
                selectedTools = chosen.length > 0 ? chosen : undefined;
              }
              if (selectedTools === undefined || selectedTools.length > 0) {
                const aiResults = await generateAiConfigs({
                  rootDir: rootPath,
                  analysisDir: analysisDirRef,
                  projectName: repoStructure.projectName ?? 'project',
                  tools: selectedTools,
                });
                logger.blank();
                console.log('  Agent config files:');
                for (const { rel, created } of aiResults) {
                  const tag = created ? '(created)' : '(already exists)';
                  console.log(`    ├─ ${rel}  ${tag}`);
                }
                logger.blank();
              }
            }

            logger.info('Next step', "Run 'openlore generate' to create OpenSpec files");
            return;
          } catch (readErr) {
            logger.debug(`Could not read existing analysis summary: ${(readErr as Error).message}`);
          }
        } else {
          logger.discovery('Analysis is missing, incomplete or out of date — re-analyzing...');
          logger.blank();
        }
      }

      // ========================================================================
      // PHASE 3: RUN ANALYSIS
      // ========================================================================
      // Ensure output directory exists
      await ensureOutputDir(outputPath);

      const cleanState = await cleanBuildState(rootPath);
      const result = await runAnalysis(rootPath, outputPath, {
        maxFiles: opts.maxFiles,
        include: opts.include,
        exclude: opts.exclude,
      });

      // ========================================================================
      // PHASE 4: DISPLAY RESULTS
      // ========================================================================
      logger.blank();
      logger.section('Analysis Complete');

      const { repoMap, depGraph, artifacts } = result;

      // Summary
      console.log('');
      console.log('  Repository Structure:');
      console.log(`    ├─ Files analyzed: ${repoMap.summary.analyzedFiles}`);
      console.log(`    ├─ High-value files: ${repoMap.highValueFiles.length}`);
      console.log(`    ├─ Languages: ${repoMap.summary.languages.slice(0, 3).map(l => l.language).join(', ')}`);
      console.log(`    └─ Architecture: ${artifacts.repoStructure.architecture.pattern}`);
      console.log('');

      console.log('  Dependency Graph:');
      console.log(`    ├─ Nodes: ${depGraph.statistics.nodeCount}`);
      console.log(`    ├─ Edges: ${depGraph.statistics.edgeCount}`);
      console.log(`    ├─ Clusters: ${depGraph.statistics.clusterCount}`);
      if (depGraph.statistics.cycleCount > 0) {
        console.log(`    ├─ ⚠ Circular dependencies: ${depGraph.statistics.cycleCount}`);
      }
      console.log(`    └─ Average degree: ${depGraph.statistics.avgDegree.toFixed(1)}`);
      console.log('');

      // Call Graph
      const cg = artifacts.llmContext.callGraph;
      if (cg && cg.stats?.totalNodes > 0) {
        console.log('  Call Graph (static analysis):');
        console.log(`    ├─ Functions: ${cg.stats.totalNodes}`);
        console.log(`    ├─ Internal calls: ${cg.stats.totalEdges}`);
        if (cg.hubFunctions?.length > 0) {
          const hubs = cg.hubFunctions.slice(0, 3).map(f => `${f.name}(fanIn=${f.fanIn})`).join(', ');
          console.log(`    ├─ Hub functions: ${hubs}`);
        }
        if (cg.layerViolations?.length > 0) {
          console.log(`    ├─ ⚠ Layer violations: ${cg.layerViolations.length}`);
        }
        console.log(`    └─ Entry points: ${cg.entryPoints?.length ?? 0}`);
        console.log('');
      }

      // Refactor priorities (read from disk if available)
      try {
        const { readFile: rf } = await import('node:fs/promises');
        const rp = JSON.parse(await rf(join(outputPath, ARTIFACT_REFACTOR_PRIORITIES), 'utf-8'));
        if (rp?.stats?.withIssues > 0) {
          const s = rp.stats;
          const badges = [
            s.unreachable   > 0 ? `${s.unreachable} unreachable`  : null,
            s.highFanIn     > 0 ? `${s.highFanIn} hub overload`   : null,
            s.highFanOut    > 0 ? `${s.highFanOut} god function`   : null,
            s.srpViolations > 0 ? `${s.srpViolations} SRP`        : null,
            s.cyclesDetected> 0 ? `${s.cyclesDetected} cycle`     : null,
            s.inCloneGroup  > 0 ? `${s.inCloneGroup} duplicate`   : null,
          ].filter(Boolean).join('  ·  ');

          const issueLabel: Record<string, string> = {
            unreachable:       'dead code',
            high_fan_in:       `hub   fanIn`,
            high_fan_out:      `god   fanOut`,
            multi_requirement: 'SRP',
            in_cycle:          'cycle',
            in_clone_group:    'clone',
          };

          console.log(`  Refactoring Candidates  (${s.withIssues}/${s.totalFunctions} functions):`);
          console.log(`    ${badges}`);
          console.log('');

          const top = (rp.priorities as Array<{ function: string; file: string; fanIn: number; fanOut: number; issues: string[]; requirements: string[] }>).slice(0, 7);
          if (top.length === 0) {
            console.log('    (no refactoring candidates)');
          } else {
            const maxNameLen = Math.max(...top.map(p => (p.function ?? '').length), 8);
            const maxFileLen = Math.max(...top.map(p => (p.file?.split('/').pop() ?? '').length), 8);

            for (const p of top) {
              const name  = (p.function ?? '').padEnd(maxNameLen);
              const file  = (p.file?.split('/').pop() ?? '').padEnd(maxFileLen);
              const main  = p.issues?.[0];
              const val   = main === 'high_fan_in'  ? `fanIn=${p.fanIn}`
                          : main === 'high_fan_out' ? `fanOut=${p.fanOut}`
                          : main === 'in_cycle'     ? `cycle`
                          : main === 'unreachable'  ? `unreachable`
                          : `${p.requirements?.length ?? 0} req`;
              const extra = (p.issues ?? []).slice(1).map(i => issueLabel[i] ?? i).join(', ');
              const reqs  = (p.requirements?.length ?? 0) > 0 ? `  [${p.requirements.slice(0,2).join(', ')}${p.requirements.length > 2 ? '…' : ''}]` : '';
              console.log(`    ${name}  ${file}  ${val.padEnd(12)}${extra ? '  +' + extra : ''}${reqs}`);
            }
          }

          if (rp.cycles?.length > 0) {
            console.log('');
            for (const c of rp.cycles as Array<{ size: number; participants: Array<{ function: string; file: string }> }>) {
              const names = c.participants.map(p => p.function).join(' ↔ ');
              console.log(`    ⚠ Cycle: ${names}`);
            }
          }

          console.log('');
          console.log(`    → ${outputDisplay}refactor-priorities.json`);
          console.log('');
        }
      } catch (rpErr) {
        logger.debug(`Refactor priorities not available: ${(rpErr as Error).message}`);
      }

      // Duplicate code detection
      try {
        const { readFile: rf } = await import('node:fs/promises');
        const dup = JSON.parse(await rf(join(outputPath, 'duplicates.json'), 'utf-8'));
        if (dup?.stats?.cloneGroupCount > 0) {
          const s = dup.stats;
          const severity = s.duplicationRatio >= 0.2 ? '⚠'
                           : s.duplicationRatio >= 0.1 ? 'ℹ'
                           : ' ';
          console.log(`  ${severity} Code Duplication  (${s.duplicatedFunctions}/${s.totalFunctions} functions):`);
          console.log(`    ├─ Ratio: ${(s.duplicationRatio * 100).toFixed(1)}%`);
          console.log(`    ├─ Clone groups: ${s.cloneGroupCount}`);

          // Show top clone types
          const typeCounts: Record<string, number> = { exact: 0, structural: 0, near: 0 };
          for (const group of dup.cloneGroups) {
            typeCounts[group.type]++;
          }
          const typeLabels = Object.entries(typeCounts)
            .filter(([_, count]) => count > 0)
            .map(([type, count]) => `${count} ${type}`)
            .join('  ·  ');

          console.log(`    └─ Types: ${typeLabels}`);

          // Show top 5 clone groups
          if (dup.cloneGroups.length > 0) {
            console.log('');
            console.log('  Top 5 Clone Groups:');
            const topGroups = dup.cloneGroups
              .sort((a: CloneGroup, b: CloneGroup) => b.instances.length - a.instances.length)
              .slice(0, 5);

            for (const group of topGroups) {
              const files = group.instances.map((i: CloneInstance) => {
                const fileParts = i.file.split('/');
                return `${fileParts[fileParts.length - 2]}/${fileParts[fileParts.length - 1]}:${i.functionName}`;
              }).join('  ');

              console.log(`    ${group.type.padEnd(10)} (${group.instances.length}x, ${group.lineCount} lines): ${files}`);
            }
          }

          console.log('');
          console.log(`    → ${outputDisplay}duplicates.json`);
          console.log('');
        }
      } catch (dupErr) {
        logger.debug(`Duplicates report not available: ${(dupErr as Error).message}`);
      }

      // Detected domains
      if (artifacts.repoStructure.domains.length > 0) {
        console.log('  Detected Domains:');
        for (let i = 0; i < Math.min(artifacts.repoStructure.domains.length, 6); i++) {
          const domain = artifacts.repoStructure.domains[i];
          const isLast = i === Math.min(artifacts.repoStructure.domains.length, 6) - 1;
          const prefix = isLast ? '└─' : '├─';
          console.log(`    ${prefix} ${domain.name} (${domain.files.length} files)`);
        }
        if (artifacts.repoStructure.domains.length > 6) {
          console.log(`       ... and ${artifacts.repoStructure.domains.length - 6} more`);
        }
        console.log('');
      }

      // Generate ARCHITECTURE.md from cached analysis (no LLM)
      let architectureMdWritten = false;
      try {
        const ctx = artifacts.llmContext ?? null;
        const overview = buildArchitectureOverview(depGraph, ctx, rootPath);
        await writeArchitectureMd(outputPath, overview);
        architectureMdWritten = true;
      } catch (archErr) {
        logger.debug(`ARCHITECTURE.md generation skipped: ${(archErr as Error).message}`);
      }

      // Generate .openlore/analysis/CODEBASE.md — agent-readable architecture digest
      const digestWritten = await generateCodebaseDigest(
        artifacts.llmContext,
        depGraph,
        { rootPath, outputDir: outputPath },
      );

      // Generate AI tool config files — prompt user to select which assistants
      let aiConfigsCreated: AiConfigResult[] = [];
      if (opts.aiConfigs) {
        let selectedTools: AiTool[] | undefined;

        if (process.stdin.isTTY) {
          const { checkbox } = await import('@inquirer/prompts');
          const chosen = await checkbox<AiTool>({
            message: 'Generate config files for which AI assistants?',
            choices: AI_TOOL_TARGETS.map(t => ({
              name: t.label,
              value: t.tool,
              checked: true,
            })),
          });
          selectedTools = chosen.length > 0 ? chosen : undefined;
        }
        // Non-TTY: generate for all tools (CI / pipe usage)

        if (selectedTools === undefined || selectedTools.length > 0) {
          aiConfigsCreated = await generateAiConfigs({
            rootDir: rootPath,
            analysisDir: analysisDirRef,
            projectName: result.repoMap.metadata.projectName,
            tools: selectedTools,
          });
        }
      }

      // Files generated
      console.log('  Output Files:');
      console.log(`    ├─ ${outputDisplay}repo-structure.json`);
      console.log(`    ├─ ${outputDisplay}dependency-graph.json`);
      console.log(`    ├─ ${outputDisplay}llm-context.json`);
      console.log(`    ├─ ${outputDisplay}dependencies.mermaid`);
      if (artifacts.repoStructure.schemas.length > 0) {
        console.log(`    ├─ ${outputDisplay}schema-inventory.json  (${artifacts.repoStructure.schemas.length} table(s))`);
      }
      if (artifacts.repoStructure.routeInventory.total > 0) {
        console.log(`    ├─ ${outputDisplay}route-inventory.json  (${artifacts.repoStructure.routeInventory.total} route(s))`);
      }
      if (artifacts.repoStructure.middleware.length > 0) {
        console.log(`    ├─ ${outputDisplay}middleware-inventory.json  (${artifacts.repoStructure.middleware.length} middleware entry(ies))`);
      }
      if (artifacts.repoStructure.uiComponents.length > 0) {
        console.log(`    ├─ ${outputDisplay}ui-inventory.json  (${artifacts.repoStructure.uiComponents.length} UI component(s))`);
      }
      if (artifacts.repoStructure.envVars.length > 0) {
        console.log(`    ├─ ${outputDisplay}env-inventory.json  (${artifacts.repoStructure.envVars.length} env var(s))`);
      }
      // CODEBASE.md (digestWritten) is the last branch when present, so it owns the
      // └─ corner; otherwise the corner falls to ARCHITECTURE.md / SUMMARY.md.
      if (architectureMdWritten) {
        console.log(`    ├─ ${outputDisplay}SUMMARY.md`);
        console.log(`    ${digestWritten ? '├─' : '└─'} ${outputDisplay}ARCHITECTURE.md`);
      } else {
        console.log(`    ${digestWritten ? '├─' : '└─'} ${outputDisplay}SUMMARY.md`);
      }
      if (digestWritten) {
        console.log(`    └─ ${outputDisplay}CODEBASE.md`);
        console.log('');
        console.log('  Agent setup (one-time):');
        console.log(`    Add to your agent context file (CLAUDE.md / QWEN.md / GIGACODE.md / AGENTS.md / .clinerules):`);
        console.log('');
        console.log(`    @.openlore/analysis/CODEBASE.md`);
        console.log('');
        console.log('    ## openlore MCP tools — when to use them');
        console.log('    | Situation                                       | Tool                              |');
        console.log('    |-------------------------------------------------|-----------------------------------|');
        console.log("    | Don't know which file/function handles a concept | search_code                      |");
        console.log('    | Need call topology across many files            | get_subgraph / analyze_impact     |');
        console.log('    | Starting a new task on an unfamiliar codebase   | orient                            |');
        console.log('    | Planning where to add a feature                 | suggest_insertion_points          |');
        console.log('    | Checking if code still matches spec             | check_spec_drift                  |');
        console.log('    | Finding spec requirements by meaning            | search_specs                      |');
      }
      console.log('');
      if (aiConfigsCreated.length > 0) {
        console.log('  Agent config files:');
        for (const { rel, created } of aiConfigsCreated) {
          const tag = created ? '(created)' : '(already exists)';
          console.log(`    ├─ ${rel}  ${tag}`);
        }
      } else {
        console.log('  Agent config files: not generated');
        console.log('    Tip: Re-run with --ai-configs to generate context files (CLAUDE.md / QWEN.md / GIGACODE.md / .cursorrules / AGENTS.md), etc.');
      }
      console.log('');

      // ========================================================================
      // PHASE 5: BUILD SEARCH INDEX
      // ========================================================================
      // Always build an index so orient() works. With embeddings when available,
      // otherwise (or with --no-embed) a keyword-only BM25 index.
      await runEmbedStep(rootPath, outputPath, openloreConfig, opts.force ?? false, result.artifacts.llmContext, keywordOnly, cleanState);

      // Duration
      const totalDuration = Date.now() - startTime;
      console.log(`  Total time: ${formatDuration(totalDuration)}`);
      console.log('');

      logger.success('Ready for generation!');
      logger.blank();
      logger.info('Next step', "Run 'openlore generate' to create OpenSpec files");

    } catch (error) {
      logger.error(`Analysis failed: ${(error as Error).message}`);
      if (process.env.DEBUG) {
        console.error(error);
      }
      process.exitCode = 1;
    }
  });

// ============================================================================
// EMBED STEP HELPER
// ============================================================================

/**
 * Build (or incrementally update) the vector index from a LLMContext.
 * When llmContext is null, reads llm-context.json from outputDir (cache path).
 * Non-fatal: prints a warning on failure without throwing.
 */
async function runEmbedStep(
  rootPath: string,
  outputPath: string,
  openloreConfig: OpenLoreConfig | null,
  force: boolean,
  llmContext: import('../../core/analyzer/artifact-generator.js').LLMContext | null,
  keywordOnly = false,
  /** The commit a clean checkout was built from, or why there is none. */
  clean: { commit?: string; reason?: string } = {},
): Promise<void> {
  const cleanCommit = clean.commit;
  console.log(keywordOnly ? '  Building keyword (BM25) search index...' : '  Building semantic vector index...');
  try {
    const { EmbeddingService } = await import('../../core/analyzer/embedding-service.js');
    const { VectorIndex } = await import('../../core/analyzer/vector-index.js');
    const { publishedAnalysisFingerprint } = await import('../../core/analyzer/vector-store.js');
    const analysisFingerprint = publishedAnalysisFingerprint(outputPath);

    // Resolve embedding service — best-effort. When --no-embed was passed
    // (keywordOnly) or none is configured we build a keyword-only (BM25) index
    // rather than aborting the whole index build.
    let embedSvc: InstanceType<typeof EmbeddingService> | null = null;
    if (!keywordOnly) {
      try {
        embedSvc = EmbeddingService.fromEnv();
      } catch {
        const cfg = openloreConfig ?? await readOpenLoreConfig(rootPath);
        embedSvc = cfg ? EmbeddingService.fromConfig(cfg) : null;
      }
    }

    // Load context from disk if not provided (cache hit path). The call graph is
    // not in the artifact any more (PDLC-156) — attach it from call-graph.db, or
    // the cached path would index signatures only.
    if (!llmContext) {
      try {
        const raw = await readFile(join(outputPath, 'llm-context.json'), 'utf-8');
        llmContext = attachCallGraphFromStore(JSON.parse(raw), outputPath);
      } catch {
        console.log('    ⚠ Could not read llm-context.json — run openlore analyze --force');
        return;
      }
    }

    const cg = llmContext!.callGraph;
    const sigs = llmContext!.signatures ?? [];

    if (!cg || cg.nodes.length === 0) {
      if (VectorIndex.exists(outputPath)) {
        // A project can lose its last function. Retire the previous generation.
        await VectorIndex.build(outputPath, [], sigs, new Set(), new Set(), null, undefined, false, analysisFingerprint);
      } else {
        console.log('    ⚠ No call graph data — function index skipped');
      }
    } else {
      const hubIds = new Set(cg.hubFunctions.map(f => f.id));
      const entryIds = new Set(cg.entryPoints.map(f => f.id));

      const fileContents = new Map<string, string>();
      const uniquePaths = new Set(cg.nodes.map(n => n.filePath));
      await Promise.all([...uniquePaths].map(async fp => {
        try {
          fileContents.set(fp, await readFile(join(rootPath, fp), 'utf-8'));
        } catch { /* skip unreadable files */ }
      }));

      // Build with the embedder when available; if a configured embedder fails
      // at runtime (endpoint unreachable), warn and fall back to a BM25 index
      // rather than producing nothing.
      let result;
      try {
        result = await VectorIndex.build(
          outputPath, cg.nodes, sigs, hubIds, entryIds, embedSvc, fileContents,
          /* incremental */ !force, analysisFingerprint,
        );
      } catch (buildErr) {
        if (embedSvc) {
          // A store that refused the new generation is not an embedding failure.
          const { IndexPublicationError } = await import('../../core/analyzer/vector-store.js');
          const failure = buildErr instanceof IndexPublicationError
            ? `Publishing the semantic search index failed (${(buildErr.cause as Error)?.message ?? buildErr.message})`
            : `Embedding failed (${(buildErr as Error).message})`;
          console.log(`    ⚠ ${failure} — building keyword (BM25) index instead.`);
          result = await VectorIndex.build(
            outputPath, cg.nodes, sigs, hubIds, entryIds, null, fileContents,
            /* incremental */ false, analysisFingerprint,
          );
        } else {
          throw buildErr;
        }
      }

      if (result.hasEmbeddings) {
        const cacheNote = result.reused > 0 ? ` (${result.embedded} embedded, ${result.reused} cached)` : '';
        console.log(`    ✓ Function index built (${result.total} functions${cacheNote}, ${fileContents.size} files with skeleton bodies)`);
      } else {
        console.log(`    ✓ Built keyword (BM25) search index (${result.total} functions) — set EMBED_BASE_URL/EMBED_MODEL or add "embedding" to .openlore/config.json for semantic search.`);
      }
      console.log(`    → ${displayPathArg(rootPath, outputPath)}vector-index/`);
    }

    // Build the literal-text line index (BM25-only, separate from the symbol
    // index) so literal strings in markup/text — UI copy, error messages — are
    // findable even when they extract no symbols. Non-fatal.
    const textPublished = await runTextLineIndexing(rootPath, outputPath, analysisFingerprint, cleanCommit);
    if (textPublished) await clearDelta(outputPath);

    const specGeneration = await runSpecIndexing(rootPath, outputPath, openloreConfig, keywordOnly, analysisFingerprint);
    // The proof is optional: without it the index stays local. Say why it
    // is missing so a publisher can fix the checkout instead of guessing.
    let withheld = clean.reason;
    if (cleanCommit) {
      const fp = JSON.parse(await readFile(join(outputPath, ARTIFACT_FINGERPRINT), 'utf8'));
      if (!textPublished) withheld = 'the text index was not published';
      else if (!textPublished.proof) withheld = textPublished.withheld ?? 'the text index could not be checked against Git';
      else if (specGeneration === undefined) withheld = 'the specification index was not published';
      else if (fp.truncated || !fp.inputsSha256) withheld = 'the analysis stopped at its file limit or has unsupported settings';
      else if (!fp.hash || fp.hash !== analysisFingerprint) withheld = 'some source files could not be read or changed during the build';
      else if (fp.commit !== cleanCommit || cleanCommit !== await cleanBuildCommit(rootPath)) withheld = 'the checkout changed during the build';
      else {
        const { names, textInputsSha256 } = textPublished.proof;
        const { generation: textGeneration } = JSON.parse(await readFile(join(outputPath, 'text-line-index/text_lines.index.json'), 'utf8'));
        await writeFile(writeUnderApprovedDir(outputPath, 'text-sources.json'), JSON.stringify(names));
        await writeAtomically(outputPath, ARTIFACT_FINGERPRINT,
          JSON.stringify({ ...fp, cleanBuildCommit: cleanCommit, specGeneration, textGeneration, textInputsSha256 }));
      }
    }
    if (withheld) console.log(`    ℹ Index transfer proof not issued: ${withheld}. Local search is unaffected.`);
  } catch (embedErr) {
    console.log(`    ✗ Vector index failed: ${(embedErr as Error).message}`);
  }
  console.log('');
}

// ============================================================================
// TEXT-LINE INDEXING HELPER
// ============================================================================

/**
 * Build the literal-text line index over all walked files. Reuses the same
 * FileWalker as analysis (so it honours ignore rules and skips binaries), reads
 * each file, and indexes its non-blank lines. Non-fatal: a failure here never
 * breaks `analyze`.
 */
async function runTextLineIndexing(rootPath: string, outputPath: string, analysisFingerprint: string | null, commit?: string) {
  try {
    const { FileWalker } = await import('../../core/analyzer/file-walker.js');
    const { TextLineIndex, TEXT_INDEX_MAX_FILE_BYTES } = await import('../../core/analyzer/text-line-index.js');
    const { readFile: read } = await import('node:fs/promises');

    const walk = await new FileWalker(rootPath).walk();
    const proof = commit ? await textInputProof(rootPath, commit) : undefined;
    const files: { filePath: string; content: string }[] = [];
    await Promise.all(
      walk.files.map(async (f) => {
        if (f.size > TEXT_INDEX_MAX_FILE_BYTES) {
          proof?.oversized(f.path);
          return;
        }
        try {
          const bytes = await read(f.absolutePath);
          files.push({ filePath: f.path, content: bytes.toString('utf8') });
          proof?.add(f.path, bytes);
        } catch {
          proof?.unreadable(f.path); // Keep local search, never certify a partial read.
        }
      }),
    );

    const { lines, files: indexedFiles } = await TextLineIndex.build(outputPath, files, analysisFingerprint);
    console.log(`    ✓ Text line index built (${lines} lines across ${indexedFiles} files)`);
    console.log(`    → ${displayPathArg(rootPath, outputPath)}text-line-index/`);
    return { proof: proof?.finish(), withheld: proof?.reason };
  } catch (err) {
    console.log(`    ⚠ Text line index skipped: ${(err as Error).message}`);
    return undefined;
  }
}

// ============================================================================
// SPEC INDEXING HELPER
// ============================================================================

/**
 * Index OpenSpec specs into the vector index.
 * Looks for specs in <rootPath>/openspec/specs/ (configured or default).
 * Non-fatal: prints a warning if no specs found or embedding fails.
 */
async function runSpecIndexing(
  rootPath: string,
  outputPath: string,
  openloreConfig: OpenLoreConfig | null,
  keywordOnly = false,
  analysisFingerprint: string | null = null,
): Promise<string | null | undefined> {
  const { join: pathJoin } = await import('node:path');
  const { SpecVectorIndex } = await import('../../core/analyzer/spec-vector-index.js');
  const { readOpenLoreConfig } = await import('../../core/services/config-manager.js');

  // Resolve embedding service — best-effort. When --no-embed was passed
  // (keywordOnly) or none is configured we build a keyword-only (BM25) spec
  // index rather than skipping spec search entirely.
  let embedSvc: InstanceType<typeof EmbeddingService> | null = null;
  if (!keywordOnly) {
    try {
      embedSvc = EmbeddingService.fromEnv();
    } catch {
      const cfg = openloreConfig ?? await readOpenLoreConfig(rootPath);
      embedSvc = cfg ? EmbeddingService.fromConfig(cfg) : null;
    }
  }

  // Locate specs directory
  const specsDir = pathJoin(rootPath, OPENSPEC_DIR, OPENSPEC_SPECS_SUBDIR);
  if (!(await fileExists(specsDir))) {
    console.log(`    ℹ No ${OPENSPEC_DIR}/${OPENSPEC_SPECS_SUBDIR}/ directory found — spec index skipped`);
    return null;
  }

  const mappingJsonPath = pathJoin(outputPath, 'mapping.json');

  try {
    const decisionsDir = pathJoin(rootPath, OPENSPEC_DIR, OPENSPEC_DECISIONS_SUBDIR);
    const { recordCount, hasEmbeddings } = await SpecVectorIndex.build(outputPath, specsDir, embedSvc, mappingJsonPath, decisionsDir, analysisFingerprint);
    const specNote = hasEmbeddings ? '' : ' (keyword/BM25 — set EMBED_* for semantic spec search)';
    console.log(`    ✓ Spec index built (${recordCount} sections)${specNote}`);
    console.log(`    → ${displayPathArg(rootPath, outputPath)}vector-index/`);
    const descriptor = JSON.parse(await readFile(pathJoin(outputPath, 'vector-index/specs.index.json'), 'utf8'));
    return descriptor.generation;
  } catch (err) {
    console.log(`    ⚠ Spec index skipped: ${(err as Error).message}`);
    if (/contains no spec\.md files|No spec sections could be parsed/.test((err as Error).message)) return null;
    return undefined;
  }
}
