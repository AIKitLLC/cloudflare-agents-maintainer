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

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scrubEnvironment } from "./rul-codegraph-client.ts";

export type RuntimeManifestStatus =
  | "unbuilt"
  | "ready"
  | "rebuilding"
  | "failed"
  | "rolled-back";

export interface RuntimeManifest {
  schema_version: "1.0";
  project: string;
  runtime_name: string;
  generation: number;
  installed_fork_sha: string | null;
  installed_source_hash: string | null;
  upstream_head_sha: string | null;
  last_built_at: string | null;
  status: RuntimeManifestStatus;
  last_known_good_sha: string | null;
  last_known_good_generation: number;
}

export type DriftReason =
  | "UNBUILT_GENERATION_0"
  | "FORK_HEAD_ADVANCED"
  | "WORKING_TREE_PATCHED"
  | "UPSTREAM_SYNC_APPLIED"
  | "FORCED_REBUILD"
  | "UP_TO_DATE";

export interface DriftReport {
  drifted: boolean;
  reason: DriftReason;
  liveForkSha: string | null;
  liveSourceHash: string;
  upstreamHeadSha: string | null;
  installedForkSha: string | null;
  installedSourceHash: string | null;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (cmd: string, cwd: string) => CommandResult;

export interface SelfRebuildOptions {
  project: string;
  runtimeName: string;
  forkDir: string;
  manifestPath: string;
  watchedPaths: string[];
  buildForkRuntimeCmd: string;
  linkRuntimeCmd?: string;
  buildMaintainerCmd?: string;
  verifyGates: (generation: number) => {
    passed: boolean;
    failedGates: string[];
    modifiedForkTree?: boolean;
  };
  maxGenerations?: number;
  rollbackOnGateFailure?: boolean;
  forceRebuild?: boolean;
  runner?: CommandRunner;
}

export interface GenerationStep {
  generation: number;
  reason: DriftReason;
  buildPassed: boolean;
  gatesPassed: boolean;
  failedGates: string[];
}

export interface SelfRebuildReport {
  project: string;
  generationBefore: number;
  generationAfter: number;
  rebuilt: boolean;
  rerunPassed: boolean;
  rolledBack: boolean;
  status: RuntimeManifestStatus;
  steps: GenerationStep[];
  manifest: RuntimeManifest;
}

const IGNORED_TREE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".dogfood-venv",
  "__pycache__",
]);

export function defaultCommandRunner(cmd: string, cwd: string): CommandResult {
  const res = spawnSync("bash", ["-lc", cmd], {
    cwd,
    env: scrubEnvironment(),
    encoding: "utf8",
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export function createInitialManifest(project: string, runtimeName: string): RuntimeManifest {
  return {
    schema_version: "1.0",
    project,
    runtime_name: runtimeName,
    generation: 0,
    installed_fork_sha: null,
    installed_source_hash: null,
    upstream_head_sha: null,
    last_built_at: null,
    status: "unbuilt",
    last_known_good_sha: null,
    last_known_good_generation: 0,
  };
}

export function loadRuntimeManifest(
  manifestPath: string,
  project: string,
  runtimeName: string,
): RuntimeManifest {
  if (!fs.existsSync(manifestPath)) {
    return createInitialManifest(project, runtimeName);
  }
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<RuntimeManifest>;
  return {
    schema_version: "1.0",
    project: raw.project ?? project,
    runtime_name: raw.runtime_name ?? runtimeName,
    generation: typeof raw.generation === "number" ? raw.generation : 0,
    installed_fork_sha: raw.installed_fork_sha ?? null,
    installed_source_hash: raw.installed_source_hash ?? null,
    upstream_head_sha: raw.upstream_head_sha ?? null,
    last_built_at: raw.last_built_at ?? null,
    status: raw.status ?? "unbuilt",
    last_known_good_sha: raw.last_known_good_sha ?? null,
    last_known_good_generation:
      typeof raw.last_known_good_generation === "number" ? raw.last_known_good_generation : 0,
  };
}

export function saveRuntimeManifest(manifestPath: string, manifest: RuntimeManifest): void {
  const abs = path.resolve(manifestPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function readGitRev(dir: string, rev: string): string | null {
  if (!fs.existsSync(dir)) return null;
  const res = spawnSync("git", ["-C", dir, "rev-parse", rev], {
    encoding: "utf8",
    env: scrubEnvironment(),
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.status !== 0) return null;
  const sha = res.stdout.trim();
  return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null;
}

function collectWatchedFiles(baseDir: string, relTarget: string, out: string[]): void {
  const abs = path.resolve(baseDir, relTarget);
  if (!fs.existsSync(abs)) return;
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    out.push(abs);
    return;
  }
  if (!stat.isDirectory()) return;
  const entries = fs.readdirSync(abs, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (IGNORED_TREE_DIRS.has(entry.name)) continue;
    collectWatchedFiles(baseDir, path.join(relTarget, entry.name), out);
  }
}

export function computeWatchedTreeHash(baseDir: string, watchedPaths: string[]): string {
  const absBase = path.resolve(baseDir);
  const files: string[] = [];
  for (const target of [...watchedPaths].sort()) {
    collectWatchedFiles(absBase, target, files);
  }
  const uniqueSorted = [...new Set(files)].sort();
  const hasher = crypto.createHash("sha256");
  for (const file of uniqueSorted) {
    const rel = path.relative(absBase, file).split(path.sep).join("/");
    hasher.update(`${rel}\0`);
    hasher.update(fs.readFileSync(file));
    hasher.update("\n");
  }
  return hasher.digest("hex");
}

export function detectRuntimeDrift(
  forkDir: string,
  watchedPaths: string[],
  manifest: RuntimeManifest,
  forceRebuild = false,
): DriftReport {
  const liveForkSha = readGitRev(forkDir, "HEAD");
  const upstreamHeadSha = readGitRev(forkDir, "upstream/main");
  const liveSourceHash = computeWatchedTreeHash(forkDir, watchedPaths);

  if (forceRebuild) {
    return {
      drifted: true,
      reason: "FORCED_REBUILD",
      liveForkSha,
      liveSourceHash,
      upstreamHeadSha,
      installedForkSha: manifest.installed_fork_sha,
      installedSourceHash: manifest.installed_source_hash,
    };
  }
  if (manifest.generation === 0 || manifest.status === "unbuilt") {
    return {
      drifted: true,
      reason: "UNBUILT_GENERATION_0",
      liveForkSha,
      liveSourceHash,
      upstreamHeadSha,
      installedForkSha: manifest.installed_fork_sha,
      installedSourceHash: manifest.installed_source_hash,
    };
  }
  if (
    upstreamHeadSha &&
    manifest.upstream_head_sha &&
    upstreamHeadSha !== manifest.upstream_head_sha
  ) {
    return {
      drifted: true,
      reason: "UPSTREAM_SYNC_APPLIED",
      liveForkSha,
      liveSourceHash,
      upstreamHeadSha,
      installedForkSha: manifest.installed_fork_sha,
      installedSourceHash: manifest.installed_source_hash,
    };
  }
  if (
    liveForkSha &&
    manifest.installed_fork_sha &&
    liveForkSha !== manifest.installed_fork_sha
  ) {
    return {
      drifted: true,
      reason: "FORK_HEAD_ADVANCED",
      liveForkSha,
      liveSourceHash,
      upstreamHeadSha,
      installedForkSha: manifest.installed_fork_sha,
      installedSourceHash: manifest.installed_source_hash,
    };
  }
  if (manifest.installed_source_hash !== liveSourceHash) {
    return {
      drifted: true,
      reason: "WORKING_TREE_PATCHED",
      liveForkSha,
      liveSourceHash,
      upstreamHeadSha,
      installedForkSha: manifest.installed_fork_sha,
      installedSourceHash: manifest.installed_source_hash,
    };
  }

  return {
    drifted: false,
    reason: "UP_TO_DATE",
    liveForkSha,
    liveSourceHash,
    upstreamHeadSha,
    installedForkSha: manifest.installed_fork_sha,
    installedSourceHash: manifest.installed_source_hash,
  };
}

/**
 * Executes the autonomous Detect -> Build New Runtime (gen N -> N+1) -> Verify Gates ->
 * Post-Patch Re-Build & Re-Run -> Fail-Closed Rollback loop.
 */
export function runSelfRebuildLoop(options: SelfRebuildOptions): SelfRebuildReport {
  const runner = options.runner ?? defaultCommandRunner;
  const maxGenerations = Math.max(1, options.maxGenerations ?? 3);
  const rollbackOnFailure = options.rollbackOnGateFailure ?? true;

  const manifest = loadRuntimeManifest(
    options.manifestPath,
    options.project,
    options.runtimeName,
  );
  const generationBefore = manifest.generation;
  const steps: GenerationStep[] = [];
  let rebuilt = false;
  let rolledBack = false;
  let rerunPassed = false;
  let forceNext = options.forceRebuild ?? false;

  const buildCommands = [
    options.buildForkRuntimeCmd,
    options.linkRuntimeCmd,
    options.buildMaintainerCmd,
  ].filter((c): c is string => Boolean(c && c.trim().length > 0));

  let attempts = 0;
  while (attempts < maxGenerations) {
    const drift = detectRuntimeDrift(
      options.forkDir,
      options.watchedPaths,
      manifest,
      forceNext,
    );
    forceNext = false;

    if (!drift.drifted && attempts > 0) {
      break;
    }

    const nextGen = drift.drifted ? manifest.generation + 1 : manifest.generation;
    let buildPassed = true;

    if (drift.drifted) {
      rebuilt = true;
      manifest.status = "rebuilding";
      for (const cmd of buildCommands) {
        const res = runner(cmd, options.forkDir);
        if (res.exitCode !== 0) {
          buildPassed = false;
          break;
        }
      }
    }

    if (!buildPassed) {
      steps.push({
        generation: nextGen,
        reason: drift.reason,
        buildPassed: false,
        gatesPassed: false,
        failedGates: ["GATE-BUILD-TEST", "GATE-SELF-REBUILD-RERUN"],
      });
      if (rollbackOnFailure && manifest.last_known_good_generation > 0) {
        manifest.status = "rolled-back";
        manifest.generation = manifest.last_known_good_generation;
        manifest.installed_fork_sha = manifest.last_known_good_sha;
        rolledBack = true;
      } else {
        manifest.status = "failed";
        manifest.generation = nextGen;
      }
      rerunPassed = false;
      saveRuntimeManifest(options.manifestPath, manifest);
      return {
        project: options.project,
        generationBefore,
        generationAfter: manifest.generation,
        rebuilt,
        rerunPassed,
        rolledBack,
        status: manifest.status,
        steps,
        manifest,
      };
    }

    const gateOutcome = options.verifyGates(nextGen);
    steps.push({
      generation: nextGen,
      reason: drift.reason,
      buildPassed: true,
      gatesPassed: gateOutcome.passed,
      failedGates: gateOutcome.failedGates,
    });

    if (!gateOutcome.passed) {
      if (rollbackOnFailure && manifest.last_known_good_generation > 0) {
        manifest.status = "rolled-back";
        manifest.generation = manifest.last_known_good_generation;
        manifest.installed_fork_sha = manifest.last_known_good_sha;
        rolledBack = true;
      } else {
        manifest.status = "failed";
        manifest.generation = nextGen;
      }
      rerunPassed = false;
      saveRuntimeManifest(options.manifestPath, manifest);
      return {
        project: options.project,
        generationBefore,
        generationAfter: manifest.generation,
        rebuilt,
        rerunPassed,
        rolledBack,
        status: manifest.status,
        steps,
        manifest,
      };
    }

    const afterHash = computeWatchedTreeHash(options.forkDir, options.watchedPaths);
    manifest.generation = nextGen;
    manifest.installed_fork_sha = drift.liveForkSha ?? manifest.installed_fork_sha;
    manifest.installed_source_hash = drift.liveSourceHash;
    manifest.upstream_head_sha = drift.upstreamHeadSha ?? manifest.upstream_head_sha;
    manifest.last_built_at = new Date().toISOString();
    manifest.status = "ready";
    manifest.last_known_good_sha = manifest.installed_fork_sha;
    manifest.last_known_good_generation = nextGen;
    rerunPassed = true;

    attempts += 1;
    // If verification/improve modified watched fork files, loop to rebuild & re-run on gen N+1!
    const patchedDuringRun =
      gateOutcome.modifiedForkTree === true || afterHash !== drift.liveSourceHash;
    if (!patchedDuringRun) {
      break;
    }
  }

  saveRuntimeManifest(options.manifestPath, manifest);
  return {
    project: options.project,
    generationBefore,
    generationAfter: manifest.generation,
    rebuilt,
    rerunPassed,
    rolledBack,
    status: manifest.status,
    steps,
    manifest,
  };
}
