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

## 3. Governance Checklist

- [ ] Target is fork `tuannx/agents` only (zero automated writes to upstream `cloudflare/agents`).
- [ ] Auto-merge eligible only on `auto/arcade-*` or `auto/fix-*` with 100% blocking gates passing.
- [ ] Zero secrets or literal credential prefixes committed.
- [ ] `maintainer-loop.yml` remains strictly `workflow_dispatch` only (zero cron/schedule).
