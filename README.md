<h1 align="center">OpenLore</h1>

<p align="center">
  <strong>Code intelligence and guardrails for AI coding agents.</strong><br>
  OpenLore maps your code on your machine, tells your agent what it needs to know while it works,<br>
  and checks what it changes. Local. Deterministic. No API key.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/openlore"><img src="https://img.shields.io/npm/v/openlore?color=2563eb&label=npm&logo=npm&logoColor=white" alt="npm version"></a>
  <a href="https://github.com/clay-good/OpenLore/actions/workflows/ci.yml"><img src="https://github.com/clay-good/OpenLore/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/openlore?color=22c55e" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/languages-21%20%2B%2013%20IaC-f97316" alt="21 languages + 13 IaC ecosystems">
  <img src="https://img.shields.io/badge/tests-5500%2B-success" alt="5500+ tests">
  <img src="https://img.shields.io/badge/API_key-not_required-0ea5e9" alt="No API key required">
</p>

## Install

Works with Claude Code, Codex, Pi, Cursor, Cline, Continue, and any MCP client. Needs Node.js 22.22+.

```bash
npm install -g openlore && openlore install
```

`openlore install` finds the agents on your machine, wires each one, and builds the index. A new
repository indexes itself the first time you work in it. `openlore doctor` checks the setup.

- **Claude Code plugin:** `claude plugin marketplace add clay-good/OpenLore`, then
  `claude plugin install openlore@openlore`. See [the plugin README](plugin/README.md).
- **Pi:** `pi install npm:openlore`. See [the Pi guide](docs/install.md#pi-pidev).
- **Any MCP client:**
  `{ "mcpServers": { "openlore": { "command": "npx", "args": ["-y", "openlore", "mcp"] } } }`

## What your agent gets

OpenLore keeps a graph of every function, who calls it, which tests assert on it, which decisions
govern it, and which infrastructure deploys it. It pushes the part that matters at five moments:

| Moment | What the agent gets |
|---|---|
| You send a prompt | The functions, callers, and tests behind the code you named |
| It first touches a file | Who calls into it, the decisions tied to it, and the tests that assert on it |
| Before an edit | An import or call that does not resolve; an edit to a generated or vendored file |
| After an edit | A weakened test: a skipped test, a removed assertion, an added `@ts-ignore` |
| Before it stops | One receipt: what changed, which tests reach it, and which exports and API contracts it breaks |

A new session also starts with a short brief, and a compaction ends with a handoff of the work in
flight. Every finding carries proof and one action: the agent fixes it, records a decision, or
raises it to you. When nothing is new, OpenLore says nothing.

Every answer carries a lease. When the code it described changes, the agent gets a short,
factual freshness note and checks again. Notes and decisions are anchored to symbols: a rename
carries them along, and a change to the code marks them stale. Everything is advisory until you
choose to block: `openlore enforce` is one commit gate with a policy per finding. See
[CI and review](docs/ci-cd.md).

## Tools the agent can call

The default set has 15 tools. Your agent calls them on its own.

| Job | Tools |
|---|---|
| Orient and search | `orient`, `search_code`, `get_map`, `get_landmarks`, `get_function_skeleton` |
| Follow the graph | `get_subgraph`, `find_path`, `trace_execution_path`, `suggest_insertion_points` |
| Weigh a change | `analyze_impact`, `blast_radius` |
| Check a fact | `verify_claim` (`confirmed`, `refuted`, or `unverifiable`, with file and line), `recall` |
| Prepare a spec | `prepare_spec_generation`, `prepare_spec_repair` |

Run with `--preset full` for all 84 tools, including test selection, dead-code detection, and
architecture checks. See [the tool reference](docs/mcp-tools.md).

## Limits and cost

- **Moments depend on the client.** No moment has a saved live run yet, so none is listed as
  supported. Replay-tested with documented payloads: Claude Code (7 moments), Codex (4), Pi (2).
  See [client support](docs/install.md#client-support). Every MCP client gets the tools.
- **Static analysis only.** A call made through reflection or a computed name may not be in the
  graph. OpenLore says "not assessed" and why; it does not guess.
- **Small repositories.** On a small repository the agent already knows, OpenLore can cost more
  tokens than it saves. The measured wins and losses are in
  [the benchmarks](docs/AGENT-BENCHMARKS.md); `openlore prove --estimate` measures your repository.
- **Cost.** No account and no API key. The first index build takes seconds to minutes, by
  repository size. The index lives in `.openlore/`; delete it and your repository is as it was.
- **Private by default.** Everything runs on your machine, and your code never leaves it. Two
  diagnostics exist, both off by default and both kept local. `OPENLORE_TELEMETRY=1` records tool
  calls, agent identity, latency, error messages, decision titles, and lease events to
  `.openlore/telemetry/`. `OPENLORE_LLM_LOGS=1` keeps the prompts and responses of the optional
  spec-generation commands, with secrets redacted, in `.openlore/logs/`. See
  [configuration](docs/configuration.md).

## Languages

21 languages, 13 infrastructure formats, and API contracts (OpenAPI, protobuf, GraphQL) in one
graph. See [language support](docs/language-support.md), [infrastructure](docs/iac.md), and
[contracts](docs/contracts.md). Written intent is read where it is: OpenSpec, Spec Kit, BMAD, ADR
folders, and plain requirements. None is required. See [spec sources](docs/spec-sources.md).

## Reuse a full analysis in a fresh clone

Use a trusted build of the same commit with identical source bytes, specs, analysis settings and a compatible OpenLore version. This is a manual transfer. Cross-OS compatibility and automatic distribution through OpenSpec Store are outside its scope.

1. **Build** in a clean, initialized checkout with no previous index. Run `openlore analyze --force --no-embed` for keyword search or `openlore analyze --force --embed` for semantic search. Check for skipped files, truncation and embedding fallback. Stop writers and watchers, close database connections and confirm SQLite has checkpointed the WAL. Never discard a live WAL.
2. **Review** the snapshot before sharing. Search tables contain source text. Even a clean build can put decisions, author emails and commit history in `call-graph.db`. Share only with readers authorized for the code and all included data. Keep personal data, secrets and private history out of the transfer. If unsure, build locally.
3. **Prepare the clone** with `openlore init` if needed. Match the storage backend, embedding model and vector dimensions. LanceDB requires its runtime. Qdrant descriptors require access to the original collections. Copy only the complete `.openlore/analysis/` directory into the same empty location in the clone. Leave existing indexes, local configuration, memory and logs untouched.
4. **Check** the saved tables with `openlore doctor --index-only --json` and try `openlore orient --task "known symbol"`. After edits, run `openlore reindex` to update search and the graph. Retry an interrupted update after fixing the cause. For missing history, incompatible data or fresh repository summaries, repeat the full build locally.



## Documentation

| I want to | Read |
|---|---|
| Install and wire an agent | [Install guide](docs/install.md) |
| Find a page by task | [Documentation index](docs/README.md) |
| Look up a command or a setting | [CLI](docs/cli-reference.md) · [Configuration](docs/configuration.md) |
| Fix a problem | [Troubleshooting](docs/TROUBLESHOOTING.md) |
| Compare OpenLore with other tools | [How OpenLore compares](docs/PHILOSOPHY.md#how-openlore-compares) |
| See how it works and what is next | [Architecture](docs/ARCHITECTURE.md) · [Roadmap](ROADMAP.md) |

## Development and community

```bash
npm install
npm run build
npm run test:run  # 5500+ unit tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and the
[code of conduct](CODE_OF_CONDUCT.md). Questions and bugs go to
[GitHub issues](https://github.com/clay-good/OpenLore/issues). MIT licensed.
