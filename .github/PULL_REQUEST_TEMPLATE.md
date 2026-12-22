<!--
  AI-assisted draft disclosure: state explicitly if an agent assisted this PR.
  Every claim must map to verifiable evidence (test name, artifact field, or commit SHA).
-->

## 1. Seven Mandatory Axes

| Axis | Summary & Verifiable Evidence |
| --- | --- |
| **WHY** | |
| **SKY** | |
| **Goals** | |
| **Rules** | |
| **Gates** | |
| **Arch** | |
| **Sec** | |

## 2. Vital, Extended & Custom Gates (12 + 2 + 3)

| Gate | Canonical ID | Passed? | Evidence |
| --- | --- | --- | --- |
| Build & Test | `GATE-BUILD-TEST` | [ ] | |
| Lint & Format | `GATE-LINT-FORMAT` | [ ] | |
| Arcade 2-Level | `GATE-ARCADE-L1-L2` | [ ] | |
| ArcadeAttest | `GATE-ARCADE-ATTEST` | [ ] | |
| Redteam Doctrine | `GATE-REDTEAM-DOCTRINE` | [ ] | |
| Defect: Persistence Symmetry | `GATE-DEFECT-PERSISTENCE-SYMMETRY` | [ ] | |
| Defect: Multipass Guard | `GATE-DEFECT-MULTIPASS-GUARD` | [ ] | |
| Defect: Exception Contract | `GATE-DEFECT-EXCEPTION-CONTRACT` | [ ] | |
| Defect: Observability Trajectory | `GATE-DEFECT-OBSERVABILITY-TRAJECTORY` | [ ] | |
| `rul-codegraph` MCP | `GATE-RUL-CODEGRAPH` | [ ] | |
| Dogfood Self-Host | `GATE-DOGFOOD-SELFHOST` | [ ] | |
| Self-Rebuild & Re-Run | `GATE-SELF-REBUILD-RERUN` | [ ] | |
| Ext: Public API Compat | `GATE-PUBLIC-API-COMPAT` | [ ] | |
| Ext: Supply-Chain Hygiene | `GATE-SUPPLYCHAIN-HYGIENE` | [ ] | |
| Custom: CF Hibernation Symmetry | `GATE-CUSTOM-CF-HIBERNATION-SYMMETRY` | [ ] | |
| Custom: CF Empty Stream Recovery | `GATE-CUSTOM-CF-EMPTY-STREAM-RECOVERY` | [ ] | |
| Custom: CF Barrel Cycle Zero | `GATE-CUSTOM-CF-BARREL-CYCLE-ZERO` | [ ] | |

## 3. 20-Vital Scorecard (Before → After → Delta)

| Metric | Before | After | Delta | Floor / Target |
| --- | ---: | ---: | ---: | --- |
| **Composite Score (20 Vitals)** | | | | `>= baseline` |
| `V01–V04` L1 Architecture (`ARCH`, `0.20`) | | | | `0` new cycles |
| `V05` LLM Prompt Cache Hit Rate (`SKY`, `0.06`) | | | | `>= 95.0%` |
| `V06–V09` L2 Execution & Primary LLM (`0.19`) | | | | `deepseek-flash` |
| `V12` CI Cache Hit Rate (`RULES`, `0.05`) | | | | `>= 95.0%` |
| `V10–V11, V13–V14` L3 CI/CD & Budget (`0.20`) | | | | `50f / 2000L` |
| `V15–V20` L4 Safety, Redteam & Learning (`0.30`) | | | | `0` secrets/smells |

## 4. Governance Checklist

- [ ] Target is fork `AIKitLLC/agents` or self `AIKitLLC/cloudflare-agents-maintainer` only (zero automated writes to upstream `cloudflare/agents`).
- [ ] Auto-merge eligible only on `auto/arcade-*` or `auto/fix-*` with 100% blocking gates passing.
- [ ] Zero secrets or literal credential prefixes committed.
- [ ] `maintainer-loop.yml` remains strictly `workflow_dispatch` only (zero cron/schedule).
