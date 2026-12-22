/*
 * Copyright 2026 AI Kit LLC.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

export const FORK_REPO = "AIKitLLC/agents";
export const SELF_REPO = "AIKitLLC/cloudflare-agents-maintainer";
export const UPSTREAM_REPO = "cloudflare/agents";
export const ALLOWED_PR_REPOS = [FORK_REPO, SELF_REPO] as const;

export const VITAL_GATES = [
  "GATE-BUILD-TEST",
  "GATE-LINT-FORMAT",
  "GATE-ARCADE-L1-L2",
  "GATE-ARCADE-ATTEST",
  "GATE-REDTEAM-DOCTRINE",
  "GATE-DEFECT-PERSISTENCE-SYMMETRY",
  "GATE-DEFECT-MULTIPASS-GUARD",
  "GATE-DEFECT-EXCEPTION-CONTRACT",
  "GATE-DEFECT-OBSERVABILITY-TRAJECTORY",
  "GATE-RUL-CODEGRAPH",
  "GATE-DOGFOOD-SELFHOST",
  "GATE-SELF-REBUILD-RERUN",
] as const;

export const EXTENDED_BLOCKING_GATES = [
  "GATE-PUBLIC-API-COMPAT",
  "GATE-SUPPLYCHAIN-HYGIENE",
] as const;

export const CUSTOM_BLOCKING_GATES = [
  "GATE-CUSTOM-CF-HIBERNATION-SYMMETRY",
  "GATE-CUSTOM-CF-EMPTY-STREAM-RECOVERY",
  "GATE-CUSTOM-CF-BARREL-CYCLE-ZERO",
] as const;

export interface ForkPrReviewInput {
  targetRepo: string;
  headBranch: string;
  isSameRepo: boolean;
  changedFiles: number;
  changedLines: number;
  maxChangedFiles?: number;
  maxChangedLines?: number;
  gateResults: Record<string, boolean>;
}

export interface ForkPrReviewVerdict {
  eligibleForAutoMerge: boolean;
  upstreamBlocked: boolean;
  vitalPassRate: number;
  missingOrFailedGates: string[];
  reasons: string[];
}

const AUTO_BRANCH_PATTERN = /^auto\/(arcade|fix)-[A-Za-z0-9._-]+$/;

/**
 * Deterministic fail-closed fork PR review & auto-merge evaluator.
 *
 * Governance invariants:
 * - Upstream (`cloudflare/agents`) is NEVER eligible for automation (owner `tuannx` approves manually).
 * - Only same-repo fork PRs on `auto/arcade-*` or `auto/fix-*` branches are eligible.
 * - Requires 12/12 Vital Gates + 2/2 Extended Gates + 3/3 Custom CF Gates passing (100%).
 */
export function evaluateForkPrAutoMerge(input: ForkPrReviewInput): ForkPrReviewVerdict {
  const reasons: string[] = [];
  const missingOrFailedGates: string[] = [];
  const maxFiles = input.maxChangedFiles ?? 50;
  const maxLines = input.maxChangedLines ?? 2000;

  const isUpstream = input.targetRepo.toLowerCase() === UPSTREAM_REPO.toLowerCase();
  if (isUpstream) {
    reasons.push(`Upstream automation is forbidden on ${UPSTREAM_REPO}; requires tuannx approval.`);
  }
  if (input.targetRepo.toLowerCase() !== FORK_REPO.toLowerCase()) {
    reasons.push(`Unexpected target repo '${input.targetRepo}' (expected fork '${FORK_REPO}').`);
  }
  if (!input.isSameRepo) {
    reasons.push("Cross-repository PRs are never auto-merged.");
  }
  if (!AUTO_BRANCH_PATTERN.test(input.headBranch)) {
    reasons.push(`Branch '${input.headBranch}' does not match auto/arcade-* or auto/fix-*.`);
  }
  if (input.changedFiles > maxFiles) {
    reasons.push(`Changed files ${input.changedFiles} exceeds limit ${maxFiles}.`);
  }
  if (input.changedLines > maxLines) {
    reasons.push(`Changed lines ${input.changedLines} exceeds limit ${maxLines}.`);
  }

  let vitalPassed = 0;
  for (const gate of VITAL_GATES) {
    if (input.gateResults[gate] === true) {
      vitalPassed += 1;
    } else {
      missingOrFailedGates.push(gate);
    }
  }
  for (const gate of [...EXTENDED_BLOCKING_GATES, ...CUSTOM_BLOCKING_GATES]) {
    if (input.gateResults[gate] !== true) {
      missingOrFailedGates.push(gate);
    }
  }

  const vitalPassRate = vitalPassed / VITAL_GATES.length;
  if (missingOrFailedGates.length > 0) {
    reasons.push(`Missing/failed blocking gates: ${missingOrFailedGates.join(", ")}`);
  }

  return {
    eligibleForAutoMerge: reasons.length === 0 && missingOrFailedGates.length === 0,
    upstreamBlocked: isUpstream,
    vitalPassRate,
    missingOrFailedGates,
    reasons,
  };
}
