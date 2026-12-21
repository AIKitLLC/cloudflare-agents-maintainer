# cloudflare-agents-maintainer

Standalone, zero-dependency TypeScript (Node 22 + Bun) self-dogfooding OSS maintainer agent for **`cloudflare/agents` ↔ `tuannx/agents`**.

Built with native Cloudflare Agents SDK idioms (`Agent` / `AIChatAgent` hibernation symmetry, `onChatRecovery`, `MCPClientManager`-style tool routing), `rul-codegraph` MCP (`rulite-mcp` with `lang: "ts"`), Meta Model API (`muse-ember-1.1` default with OpenRouter/Gemini fallback), and strict upstream read-only governance (`upstream_automation: false`).

## Features

- **Cloudflare Agents Self-Dogfooding (`src/cf-agents-maintainer.ts`)**: `EmbeddedCfChatAgent` hibernation harness, `McpClientManagerRouter`, dynamic `CF_AGENTS_FORK_DIR` (`packages/agents/dist`) binding, and CLI modes (`selfcheck`, `codegraph-improve`, `detect-drift`, `rebuild-and-rerun`, individual gates).
- **`rul-codegraph` MCP Client (`src/rul-codegraph-client.ts`, `src/ts-graph-extractor.ts`)**: secret-scrubbed stdio JSON-RPC 2.0 client using native oxc-AST `graph_ingest` (`lang: "ts"`) with `doc_ingest` + `sql_query` fallback, `graph_blast_radius`, `graph_lookup`, `vector_search` (`semanticSearch`), barrel/runtime cycle detection, and `codegraph-receipt.json` emission.
- **Self-Rebuild & Rollback (`src/self-rebuild-loop.ts`, `scripts/link-fork-cf-agents.sh`)**: drift detection (`git HEAD` + SHA-256 tree digest), `gen N → gen N+1` rebuild/re-run, and fail-closed rollback to `last_known_good_sha`.
- **Sandboxed Coding Workspace Tools (`src/workspace-tools.ts`)**: `list_files`, `search_code`, `read_file`, `edit_file`, `create_file`, `delete_file`, `move_file`, `revert_file`, `git_diff_summary` with path/package jailing, hibernation constructor guard, protected-hub guard, ESM barrel-cycle guard, and diff cap (`15f/400L` default, `35f/2000L` hard max).
- **Autonomous Optimizer & Fork Reviewer (`src/optimizer-agent.ts`, `src/fork-pr-reviewer.ts`)**: batched JSON tool loop with mandatory Turn-1 blast radius, package-subtree cooldown, lesson distillation, and fail-closed fork-only auto-merge evaluator (`12` Vital + `2` Extended + `3` Custom gates).
- **Inbound MCP Server (`src/osm-mcp-server.ts`)**: stdio JSON-RPC 2.0 server exposing the 6 canonical `osm.*` tools (`osm.list_pairs`, `osm.detect_drift`, `osm.run_dogfood_selfcheck`, `osm.self_rebuild_rerun`, `osm.cross_compare`, `osm.query_lessons`).
- **Meta Model API Client (`src/meta-muse-client.ts`)**: defaults to `muse-ember-1.1` → `muse-ember-1.0` on `https://api.meta.ai/v1` (`META_API_KEY` / `MODEL_API_KEY`, `max_tokens: 262144`, omitting `response_format`), falling back to OpenRouter and Gemini.

## Quick Start

```bash
npm run typecheck
npm test
npm run test:bun
npm run selfcheck
```

## License

Apache License, Version 2.0. See [LICENSE](LICENSE).
