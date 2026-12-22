# Agents

Standalone self-dogfooding OSS maintainer repository for **`cloudflare/agents` ↔ `AIKitLLC/agents`**.

## Source of Truth

- **`maintainer.yaml`** — canonical config for DeepSeek Flash (`deepseek-flash` on `https://api.deepseek.com/v1`), drift detection, `rul-codegraph` MCP (`lang: "ts"`), and 12 Vital + 2 Extended + 3 Custom gates.
- **`triage-state` orphan branch** — operational state (`metrics.jsonl`, `lessons.json`, `xref-index.json`, `runtime-manifest.json`, `benchmarks/`).
- **`.github/PULL_REQUEST_TEMPLATE.md`** — 7 Mandatory Axes (`WHY`, `SKY`, `Goals`, `Rules`, `Gates`, `Arch`, `Sec`) and gate checklist.

## Governance Invariants

1. **Upstream Read-Only (`upstream_automation: false`)**: Never push to, comment on, label, close, or merge `cloudflare/agents`. Every upstream proposal requires explicit owner (`tuannx`) approval.
2. **Fork Auto-Merge Policy**: Eligible **only** on same-repo PRs targeting `AIKitLLC/agents` on `auto/arcade-*` or `auto/fix-*` branches when 12/12 Vital + 2/2 Extended + 3/3 Custom gates pass (`evaluateForkPrAutoMerge`).
3. **Manual Triggers Only**: `.github/workflows/maintainer-loop.yml` uses `workflow_dispatch` exclusively (zero `schedule` / `cron`).
4. **LLM Priority**: Default provider is DeepSeek Flash (`deepseek-flash` on `https://api.deepseek.com/v1`, `DEEPSEEK_API_KEY`, `max_tokens: 262144`, omitting `response_format`), falling back to OpenRouter and Gemini.
5. **Codegraph**: Native `rulite-mcp` `graph_ingest` MUST pass `lang: "ts"` (NOT `"typescript"`).
6. **No Secrets**: Scrub credential env vars before spawning subprocesses; never commit tokens or literal credential-like prefixes.

## Commands

```bash
npm run typecheck     # Node 22 strip-types syntax check
npm test              # Node 22 node:test suite (zero external deps)
npm run test:bun      # Bun test suite
npm run selfcheck     # Embedded Cloudflare Agent + custom gates + live rulite-mcp check
npm run mcp:stdio     # Serve inbound oss-maintainer-mcp (6 osm.* tools) over stdio
bash scripts/link-fork-cf-agents.sh --mode detect-drift --fork-dir /path/to/AIKitLLC/agents
```
