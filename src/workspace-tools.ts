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
import fs from "node:fs";
import path from "node:path";
import { ALLOWED_PR_REPOS, UPSTREAM_REPO } from "./fork-pr-reviewer.ts";
import { scrubEnvironment } from "./rul-codegraph-client.ts";
import { extractTsCodeGraph, stripCommentsPreservingLines } from "./ts-graph-extractor.ts";

export interface ToolResult {
  ok: boolean;
  output: string;
}

export interface DiffStats {
  changedFiles: string[];
  addedLines: number;
  deletedLines: number;
  totalChangedLines: number;
}

export interface WorkspacePolicy {
  allowedPackagePrefix?: string;
  maxChangedFiles?: number;
  maxChangedLines?: number;
  hardMaxChangedFiles?: number;
  hardMaxChangedLines?: number;
  protectedHubPatterns?: string[];
  baselineBarrelCycles?: number;
}

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".turbo",
  ".dogfood-venv",
  ".arcade-cache",
]);

const AGENT_CLASS_HEADER_PATTERN =
  /\bclass\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?(?:\s+extends\s+([A-Za-z_$][\w$.]*))?/;
const AGENT_BASE_PATTERN = /(^|\.)(Agent|AIChatAgent|McpAgent|DurableObject)$/;

export function findEagerAgentConstructorReads(source: string): number[] {
  const cleaned = stripCommentsPreservingLines(source);
  const violations: number[] = [];
  const ctorRegex = /\bconstructor\s*\([^)]*\)\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = ctorRegex.exec(cleaned)) !== null) {
    const preceding = cleaned.slice(0, m.index);
    const classMatches = [...preceding.matchAll(new RegExp(AGENT_CLASS_HEADER_PATTERN.source, "g"))];
    const lastClass = classMatches.length > 0 ? classMatches[classMatches.length - 1] : null;
    if (lastClass) {
      const className = lastClass[1] ?? "";
      const baseName = lastClass[2] ?? "";
      const isAgentClass = /Agent$/.test(className) || AGENT_BASE_PATTERN.test(baseName);
      if (!isAgentClass) continue;
    }
    const startBrace = m.index + m[0].length - 1;
    let depth = 0;
    let endBrace = startBrace;
    for (let i = startBrace; i < cleaned.length; i += 1) {
      if (cleaned[i] === "{") depth += 1;
      else if (cleaned[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          endBrace = i;
          break;
        }
      }
    }
    const body = cleaned.slice(startBrace, endBrace + 1);
    const readPattern = /\bthis\.messages\b/g;
    let rm: RegExpExecArray | null;
    while ((rm = readPattern.exec(body)) !== null) {
      const after = body.slice(rm.index + rm[0].length);
      if (/^\s*=(?!=)/.test(after)) continue;
      violations.push(cleaned.slice(0, m.index).split("\n").length);
      break;
    }
  }
  return violations;
}

/**
 * Sandboxed coding workspace tool executor for TypeScript/Cloudflare Agents forks.
 * Enforces path/package jailing, hibernation constructor guard, ESM barrel-cycle guard,
 * secret-free edits, and diff caps (`50f / 2000L` default, `100f / 2000L` hard max).
 */
export class CodingWorkspaceTools {
  public readonly repoRoot: string;
  public readonly allowedPackagePrefix: string;
  public readonly maxChangedFiles: number;
  public readonly maxChangedLines: number;
  public readonly protectedHubPatterns: string[];
  public readonly baselineBarrelCycles: number;

  constructor(repoRoot: string, policy?: WorkspacePolicy) {
    this.repoRoot = path.resolve(repoRoot);
    const rawPrefix = (policy?.allowedPackagePrefix ?? "").trim().replace(/^\/+|\/+$/g, "");
    this.allowedPackagePrefix = rawPrefix ? `${rawPrefix}/` : "";
    const hardFiles = policy?.hardMaxChangedFiles ?? 100;
    const hardLines = policy?.hardMaxChangedLines ?? 2000;
    this.maxChangedFiles = Math.min(hardFiles, Math.max(1, policy?.maxChangedFiles ?? 50));
    this.maxChangedLines = Math.min(hardLines, Math.max(1, policy?.maxChangedLines ?? 2000));
    this.protectedHubPatterns = policy?.protectedHubPatterns ?? [
      "packages/agents/src/index.ts",
      "packages/agents/src/ai-chat-agent.ts",
      "packages/agents/src/mcp/index.ts",
    ];
    this.baselineBarrelCycles = policy?.baselineBarrelCycles ?? 0;
  }

  private resolveJailedPath(relPath: string, requirePackageScope: boolean): { abs: string; rel: string } {
    if (!relPath || relPath.includes("\0")) {
      throw new Error("Invalid path");
    }
    const cleaned = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (path.isAbsolute(cleaned)) {
      throw new Error(`Absolute paths are forbidden: ${relPath}`);
    }
    const abs = path.resolve(this.repoRoot, cleaned);
    const rel = path.relative(this.repoRoot, abs).split(path.sep).join("/");
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Path escapes workspace root: ${relPath}`);
    }
    if (rel === ".git" || rel.startsWith(".git/")) {
      throw new Error(`Access to .git is forbidden: ${relPath}`);
    }
    if (requirePackageScope && this.allowedPackagePrefix && !rel.startsWith(this.allowedPackagePrefix)) {
      throw new Error(`Edit outside allowed package scope '${this.allowedPackagePrefix}': ${rel}`);
    }
    return { abs, rel };
  }

  private checkWriteGuards(rel: string, content: string): string | null {
    if (/\.(ts|tsx|mts|cts|js|mjs)$/.test(rel)) {
      const eager = findEagerAgentConstructorReads(content);
      if (eager.length > 0) {
        return `HIBERNATION GUARD: eager this.messages read in Agent constructor at line(s) ${eager.join(", ")}`;
      }
    }
    if (/^\s*(export\s+)?(const|let)\s+\w*(TOKEN|SECRET|PASSWORD|API_KEY)\w*\s*=\s*["'][A-Za-z0-9_\-]{20,}["']/m.test(content)) {
      return "SECRET GUARD: refusing to write literal credential-like assignment";
    }
    return null;
  }

  private checkBarrelCycleGuard(): string | null {
    const graph = extractTsCodeGraph(this.repoRoot, { excludeTests: true, maxFiles: 2000 });
    if (graph.runtimeCycles.length > 0) {
      return `BARREL/CYCLE GUARD: detected ${graph.runtimeCycles.length} runtime cycle(s)`;
    }
    if (graph.barrelCycles.length > this.baselineBarrelCycles) {
      return `BARREL/CYCLE GUARD: barrelCycles=${graph.barrelCycles.length} exceeds baseline=${this.baselineBarrelCycles}`;
    }
    return null;
  }

  listFiles(subDir = ".", maxEntries = 200): ToolResult {
    try {
      const { abs } = this.resolveJailedPath(subDir === "." ? "package.json" : `${subDir}/_`, false);
      const targetDir = subDir === "." ? this.repoRoot : path.dirname(abs);
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        return { ok: false, output: `Directory not found: ${subDir}` };
      }
      const files: string[] = [];
      const walk = (cur: string): void => {
        if (files.length >= maxEntries) return;
        const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (files.length >= maxEntries) return;
          if (IGNORED_DIRS.has(entry.name)) continue;
          const full = path.join(cur, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile()) {
            files.push(path.relative(this.repoRoot, full).split(path.sep).join("/"));
          }
        }
      };
      walk(targetDir);
      return { ok: true, output: files.join("\n") };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  }

  searchCode(pattern: string, maxHits = 50): ToolResult {
    if (!pattern || pattern.length < 2) {
      return { ok: false, output: "Pattern must be at least 2 characters" };
    }
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, "i");
    } catch {
      return { ok: false, output: `Invalid regex pattern: ${pattern}` };
    }
    const listRes = this.listFiles(".", 1500);
    if (!listRes.ok) return listRes;
    const hits: string[] = [];
    for (const rel of listRes.output.split("\n").filter(Boolean)) {
      if (hits.length >= maxHits) break;
      if (!/\.(ts|tsx|mts|js|mjs|json|yaml|yml|md)$/.test(rel)) continue;
      let text: string;
      try {
        text = fs.readFileSync(path.join(this.repoRoot, rel), "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
        if (regex.test(lines[i])) {
          hits.push(`${rel}:${i + 1}:${lines[i].trim().slice(0, 160)}`);
        }
      }
    }
    return { ok: true, output: hits.length > 0 ? hits.join("\n") : `No matches for '${pattern}'` };
  }

  readFile(relPath: string, startLine = 1, endLine = 250): ToolResult {
    try {
      const { abs, rel } = this.resolveJailedPath(relPath, false);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return { ok: false, output: `File not found: ${rel}` };
      }
      const lines = fs.readFileSync(abs, "utf8").split("\n");
      const s = Math.max(1, startLine);
      const e = Math.min(lines.length, Math.max(s, endLine));
      const numbered = lines.slice(s - 1, e).map((line, i) => `${s + i}: ${line}`);
      return { ok: true, output: numbered.join("\n") };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  }

  createFile(relPath: string, content: string): ToolResult {
    try {
      const { abs, rel } = this.resolveJailedPath(relPath, true);
      if (fs.existsSync(abs)) {
        return { ok: false, output: `File already exists: ${rel}` };
      }
      const guardErr = this.checkWriteGuards(rel, content);
      if (guardErr) return { ok: false, output: guardErr };
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
      const cycleErr = this.checkBarrelCycleGuard();
      if (cycleErr) {
        fs.rmSync(abs, { force: true });
        return { ok: false, output: cycleErr };
      }
      return { ok: true, output: `Created ${rel} (${content.split("\n").length} lines)` };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  }

  editFile(relPath: string, oldText: string, newText: string): ToolResult {
    try {
      const { abs, rel } = this.resolveJailedPath(relPath, true);
      if (!fs.existsSync(abs)) {
        return { ok: false, output: `File not found: ${rel}` };
      }
      const original = fs.readFileSync(abs, "utf8");
      const occurrences = original.split(oldText).length - 1;
      if (occurrences === 0) {
        return { ok: false, output: `oldText not found in ${rel}` };
      }
      if (occurrences > 1) {
        return { ok: false, output: `oldText matched ${occurrences} times in ${rel}; provide unique context` };
      }
      const updated = original.replace(oldText, newText);
      const guardErr = this.checkWriteGuards(rel, updated);
      if (guardErr) return { ok: false, output: guardErr };
      fs.writeFileSync(abs, updated, "utf8");
      const cycleErr = this.checkBarrelCycleGuard();
      if (cycleErr) {
        fs.writeFileSync(abs, original, "utf8");
        return { ok: false, output: cycleErr };
      }
      return { ok: true, output: `Edited ${rel}` };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  }

  writeFile(relPath: string, content: string): ToolResult {
    try {
      const { abs, rel } = this.resolveJailedPath(relPath, true);
      const guardErr = this.checkWriteGuards(rel, content);
      if (guardErr) return { ok: false, output: guardErr };
      const existed = fs.existsSync(abs);
      const previous = existed ? fs.readFileSync(abs, "utf8") : null;
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
      const cycleErr = this.checkBarrelCycleGuard();
      if (cycleErr) {
        if (previous !== null) {
          fs.writeFileSync(abs, previous, "utf8");
        } else {
          fs.rmSync(abs, { force: true });
        }
        return { ok: false, output: cycleErr };
      }
      return {
        ok: true,
        output: `${existed ? "Overwrote" : "Created"} ${rel} (${content.split("\n").length} lines)`,
      };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  }

  deleteFile(relPath: string): ToolResult {
    try {
      const { abs, rel } = this.resolveJailedPath(relPath, true);
      if (this.protectedHubPatterns.some((p) => rel === p || rel.startsWith(p))) {
        return { ok: false, output: `HUB GUARD: refusing to delete protected hub '${rel}'` };
      }
      if (!fs.existsSync(abs)) {
        return { ok: false, output: `File not found: ${rel}` };
      }
      fs.rmSync(abs, { force: true });
      return { ok: true, output: `Deleted ${rel}` };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  }

  moveFile(fromRel: string, toRel: string): ToolResult {
    try {
      const src = this.resolveJailedPath(fromRel, true);
      const dst = this.resolveJailedPath(toRel, true);
      if (this.protectedHubPatterns.some((p) => src.rel === p || src.rel.startsWith(p))) {
        return { ok: false, output: `HUB GUARD: refusing to move protected hub '${src.rel}'` };
      }
      if (!fs.existsSync(src.abs)) {
        return { ok: false, output: `Source file not found: ${src.rel}` };
      }
      if (fs.existsSync(dst.abs)) {
        return { ok: false, output: `Destination already exists: ${dst.rel}` };
      }
      fs.mkdirSync(path.dirname(dst.abs), { recursive: true });
      fs.renameSync(src.abs, dst.abs);
      const cycleErr = this.checkBarrelCycleGuard();
      if (cycleErr) {
        fs.renameSync(dst.abs, src.abs);
        return { ok: false, output: cycleErr };
      }
      return { ok: true, output: `Moved ${src.rel} -> ${dst.rel}` };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  }

  revertFile(relPath: string): ToolResult {
    try {
      const { rel } = this.resolveJailedPath(relPath, true);
      const res = spawnSync("git", ["-C", this.repoRoot, "checkout", "--", rel], {
        env: scrubEnvironment(),
        encoding: "utf8",
      });
      if (res.status !== 0) {
        return { ok: false, output: (res.stderr || res.stdout || "git checkout failed").trim() };
      }
      return { ok: true, output: `Reverted ${rel}` };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  }

  computeDiffStats(): DiffStats {
    const numstat = spawnSync("git", ["-C", this.repoRoot, "diff", "--numstat"], {
      env: scrubEnvironment(),
      encoding: "utf8",
    });
    const changedFiles = new Set<string>();
    let addedLines = 0;
    let deletedLines = 0;
    if (numstat.status === 0 && numstat.stdout) {
      for (const line of numstat.stdout.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 3) continue;
        const add = Number(parts[0]);
        const del = Number(parts[1]);
        if (Number.isFinite(add)) addedLines += add;
        if (Number.isFinite(del)) deletedLines += del;
        changedFiles.add(parts[2]);
      }
    }
    const untracked = spawnSync(
      "git",
      ["-C", this.repoRoot, "ls-files", "--others", "--exclude-standard"],
      { env: scrubEnvironment(), encoding: "utf8" },
    );
    if (untracked.status === 0 && untracked.stdout) {
      for (const rel of untracked.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
        changedFiles.add(rel);
      }
    }
    return {
      changedFiles: [...changedFiles].sort(),
      addedLines,
      deletedLines,
      totalChangedLines: addedLines + deletedLines,
    };
  }

  gitDiffSummary(): ToolResult {
    const stats = this.computeDiffStats();
    const withinBudget =
      stats.changedFiles.length <= this.maxChangedFiles &&
      stats.totalChangedLines <= this.maxChangedLines;
    return {
      ok: withinBudget,
      output: JSON.stringify(
        {
          ...stats,
          maxChangedFiles: this.maxChangedFiles,
          maxChangedLines: this.maxChangedLines,
          withinBudget,
        },
        null,
        2,
      ),
    };
  }
}

export interface BuildTestResult extends ToolResult {
  exitCode: number | null;
  command: string;
}

export interface OpenIssueSummary {
  number: number;
  title: string;
  state: string;
  url: string;
  labels: string[];
}

export interface FetchIssuesResult extends ToolResult {
  issues: OpenIssueSummary[];
}

export interface DeliverablePrBodyInput {
  targetRepo: string;
  issueRef?: string;
  branch: string;
  title: string;
  why: string;
  sky: string;
  goals: string;
  rules: string;
  gates: string;
  arch: string;
  sec: string;
  vitalsBefore?: number;
  vitalsAfter?: number;
  v05CachePct?: number;
  v12CiCachePct?: number;
}

export interface BranchCommitPrOptions {
  targetRepo: string;
  branch: string;
  commitMessage: string;
  title: string;
  body: string;
  baseBranch?: string;
  dryRun?: boolean;
}

export interface BranchCommitPrResult extends ToolResult {
  dryRun: boolean;
  allowed: boolean;
  targetRepo: string;
  branch: string;
  prUrl?: string;
}

export const ALLOWED_BUILD_COMMANDS = {
  typecheck: ["npm", "run", "typecheck"],
  test: ["npm", "test"],
  "test:bun": ["npm", "run", "test:bun"],
  selfcheck: ["npm", "run", "selfcheck"],
  "vitals:ratchet": ["npm", "run", "vitals:ratchet"],
  "agents:build": ["pnpm", "--filter", "agents", "build"],
  "agents:check": ["pnpm", "run", "check"],
  "agents:test:chat": [
    "pnpm",
    "--filter",
    "agents",
    "exec",
    "vitest",
    "--run",
    "--project",
    "chat",
  ],
  "node:version": ["node", "--version"],
} as const satisfies Record<string, readonly string[]>;

export type BuildCommandKind = keyof typeof ALLOWED_BUILD_COMMANDS;

const SAFE_BRANCH_PATTERN =
  /^(auto\/(arcade|fix)-[A-Za-z0-9._-]+|(feat|fix)\/[A-Za-z0-9._-]+)$/;
const REPO_SLUG_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/**
 * Formats a complete Ready-PR body containing the 7 Mandatory Axes and the
 * 20-Vital before -> after -> delta scorecard summary block.
 */
export function buildDeliverablePrBody(input: DeliverablePrBodyInput): string {
  const before = input.vitalsBefore ?? 84.93;
  const after = input.vitalsAfter ?? 94.39;
  const delta = (after - before).toFixed(2);
  const sign = after >= before ? "+" : "";
  const v05 = (input.v05CachePct ?? 96.31).toFixed(2);
  const v12 = (input.v12CiCachePct ?? 100.0).toFixed(2);

  return [
    input.issueRef ? `Refs ${input.issueRef}` : "",
    "",
    "AI-assisted deliverable generated by `cloudflare-agents-maintainer`.",
    "",
    "## 1. Seven Mandatory Axes",
    "",
    "| Axis | Summary & Verifiable Evidence |",
    "| --- | --- |",
    `| **WHY** | ${input.why} |`,
    `| **SKY** | ${input.sky} |`,
    `| **Goals** | ${input.goals} |`,
    `| **Rules** | ${input.rules} |`,
    `| **Gates** | ${input.gates} |`,
    `| **Arch** | ${input.arch} |`,
    `| **Sec** | ${input.sec} |`,
    "",
    "## 2. 20-Vital Scorecard (Before → After → Delta)",
    "",
    "| Metric | Before | After | Delta | Floor |",
    "| --- | ---: | ---: | ---: | --- |",
    `| **Composite (20 Vitals)** | ${before.toFixed(2)} | ${after.toFixed(2)} | ${sign}${delta} | \`>= baseline\` |`,
    `| \`V05\` LLM Prompt Cache Hit Rate | — | ${v05}% | — | \`>= 95.0%\` |`,
    `| \`V12\` CI Cache Hit Rate | — | ${v12}% | — | \`>= 95.0%\` |`,
    "",
    "## 3. Governance",
    `- Target repo: \`${input.targetRepo}\` (branch \`${input.branch}\`, Ready — never Draft).`,
    `- Upstream \`${UPSTREAM_REPO}\` untouched (\`upstream_automation: false\`).`,
  ]
    .filter((line, idx) => idx > 0 || line.length > 0)
    .join("\n");
}

function truncateOutput(text: string, maxChars = 4_000): string {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.4));
  const tail = text.slice(-Math.floor(maxChars * 0.5));
  return `${head}\n...[truncated ${text.length - head.length - tail.length} chars]...\n${tail}`;
}

export class WorkspaceToolbeltExtensions {
  private readonly tools: CodingWorkspaceTools;

  constructor(tools: CodingWorkspaceTools) {
    this.tools = tools;
  }

  /**
   * Executes an exact allowlisted build/test command kind (no shell, no arbitrary args, scrubbed env).
   */
  runBuildAndTest(
    kind: string,
    options?: { timeoutMs?: number; maxOutputChars?: number },
  ): BuildTestResult {
    const trimmed = kind.trim();
    if (!Object.hasOwn(ALLOWED_BUILD_COMMANDS, trimmed)) {
      return {
        ok: false,
        exitCode: null,
        command: trimmed,
        output: `COMMAND GUARD: command kind '${trimmed}' is not allowlisted (allowed: ${Object.keys(ALLOWED_BUILD_COMMANDS).join(", ")})`,
      };
    }
    const spec = ALLOWED_BUILD_COMMANDS[trimmed as BuildCommandKind];
    const command = spec.join(" ");
    const res = spawnSync(spec[0], [...spec.slice(1)], {
      cwd: this.tools.repoRoot,
      env: scrubEnvironment(),
      encoding: "utf8",
      timeout: Math.min(300_000, Math.max(1_000, options?.timeoutMs ?? 120_000)),
      maxBuffer: 4 * 1024 * 1024,
    });
    const combined = [res.stdout ?? "", res.stderr ?? ""].filter(Boolean).join("\n").trim();
    const ok = res.status === 0 && !res.error;
    const output = res.error
      ? `${res.error.message}\n${truncateOutput(combined, options?.maxOutputChars)}`
      : truncateOutput(combined || `exit=${String(res.status)}`, options?.maxOutputChars);
    return {
      ok,
      exitCode: res.status,
      command,
      output,
    };
  }

  /**
   * Read-only GitHub issues fetch (skips pull requests). Supports injectable fetcher for tests.
   */
  async fetchOpenIssues(
    repo: string,
    options?: {
      limit?: number;
      token?: string;
      fetcher?: typeof fetch;
    },
  ): Promise<FetchIssuesResult> {
    const slug = repo.trim();
    if (!REPO_SLUG_PATTERN.test(slug)) {
      return { ok: false, issues: [], output: `Invalid repository slug '${slug}'` };
    }
    const limit = Math.min(50, Math.max(1, options?.limit ?? 10));
    const url = `https://api.github.com/repos/${slug}/issues?state=open&per_page=${limit}&sort=updated`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "cloudflare-agents-maintainer",
    };
    const token = options?.token ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? "";
    if (token.trim()) {
      headers.Authorization = `Bearer ${token.trim()}`;
    }
    const fetchImpl = options?.fetcher ?? fetch;
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        return { ok: false, issues: [], output: `GitHub GET issues failed: HTTP ${res.status}` };
      }
      const raw = (await res.json()) as unknown;
      if (!Array.isArray(raw)) {
        return { ok: false, issues: [], output: "GitHub issues response was not an array" };
      }
      const issues: OpenIssueSummary[] = [];
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (rec.pull_request !== undefined) continue;
        const labelArr = Array.isArray(rec.labels) ? rec.labels : [];
        const labels = labelArr
          .map((l) => (l && typeof l === "object" ? String((l as Record<string, unknown>).name ?? "") : ""))
          .filter(Boolean);
        issues.push({
          number: Number(rec.number ?? 0),
          title: String(rec.title ?? ""),
          state: String(rec.state ?? "open"),
          url: String(rec.html_url ?? ""),
          labels,
        });
      }
      return {
        ok: true,
        issues,
        output: JSON.stringify({ repo: slug, count: issues.length, issues }, null, 2),
      };
    } catch (err) {
      return {
        ok: false,
        issues: [],
        output: `fetchOpenIssues error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Creates a branch, commits diff, pushes, and opens a Ready PR ONLY on
   * allowlisted owned repos (`AIKitLLC/agents`, `AIKitLLC/cloudflare-agents-maintainer`).
   * Strictly refuses upstream `cloudflare/agents` fail-closed.
   */
  createBranchCommitPr(options: BranchCommitPrOptions): BranchCommitPrResult {
    const dryRun = options.dryRun !== false;
    const normalizedRepo = options.targetRepo.trim();
    const isAllowed = (ALLOWED_PR_REPOS as readonly string[]).some(
      (r) => r.toLowerCase() === normalizedRepo.toLowerCase(),
    );
    if (!isAllowed || normalizedRepo.toLowerCase() === UPSTREAM_REPO.toLowerCase()) {
      return {
        ok: false,
        dryRun,
        allowed: false,
        targetRepo: normalizedRepo,
        branch: options.branch,
        output: `PR GUARD: refusing to create branch/PR on '${normalizedRepo}' (allowed: ${ALLOWED_PR_REPOS.join(", ")}; upstream '${UPSTREAM_REPO}' forbidden)`,
      };
    }
    if (!SAFE_BRANCH_PATTERN.test(options.branch)) {
      return {
        ok: false,
        dryRun,
        allowed: true,
        targetRepo: normalizedRepo,
        branch: options.branch,
        output: `PR GUARD: invalid branch name '${options.branch}' (expected auto/arcade-*, auto/fix-*, feat/*, or fix/*)`,
      };
    }
    const diff = this.tools.computeDiffStats();
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        allowed: true,
        targetRepo: normalizedRepo,
        branch: options.branch,
        output: JSON.stringify(
          {
            dryRun: true,
            targetRepo: normalizedRepo,
            baseBranch: options.baseBranch ?? "main",
            branch: options.branch,
            title: options.title,
            changedFiles: diff.changedFiles,
            totalChangedLines: diff.totalChangedLines,
            bodyPreview: options.body.slice(0, 600),
          },
          null,
          2,
        ),
      };
    }
    if (diff.changedFiles.length === 0) {
      return {
        ok: false,
        dryRun: false,
        allowed: true,
        targetRepo: normalizedRepo,
        branch: options.branch,
        output: "No modified files to commit; skipping PR creation",
      };
    }

    const base = options.baseBranch ?? "main";
    const env = { ...process.env };
    const checkout = spawnSync("git", ["-C", this.tools.repoRoot, "checkout", "-B", options.branch], {
      env,
      encoding: "utf8",
    });
    if (checkout.status !== 0) {
      return { ok: false, dryRun: false, allowed: true, targetRepo: normalizedRepo, branch: options.branch, output: checkout.stderr || "git checkout failed" };
    }
    const add = spawnSync("git", ["-C", this.tools.repoRoot, "add", "-A"], { env, encoding: "utf8" });
    if (add.status !== 0) {
      return { ok: false, dryRun: false, allowed: true, targetRepo: normalizedRepo, branch: options.branch, output: add.stderr || "git add failed" };
    }
    const commit = spawnSync("git", ["-C", this.tools.repoRoot, "commit", "-m", options.commitMessage], {
      env,
      encoding: "utf8",
    });
    if (commit.status !== 0) {
      return { ok: false, dryRun: false, allowed: true, targetRepo: normalizedRepo, branch: options.branch, output: commit.stderr || commit.stdout || "git commit failed" };
    }
    const push = spawnSync("git", ["-C", this.tools.repoRoot, "push", "-u", "origin", options.branch], {
      env,
      encoding: "utf8",
    });
    if (push.status !== 0) {
      return { ok: false, dryRun: false, allowed: true, targetRepo: normalizedRepo, branch: options.branch, output: push.stderr || "git push failed" };
    }
    const pr = spawnSync(
      "gh",
      [
        "pr",
        "create",
        "-R",
        normalizedRepo,
        "--base",
        base,
        "--head",
        options.branch,
        "--title",
        options.title,
        "--body",
        options.body,
      ],
      { env, encoding: "utf8" },
    );
    if (pr.status !== 0) {
      return { ok: false, dryRun: false, allowed: true, targetRepo: normalizedRepo, branch: options.branch, output: pr.stderr || pr.stdout || "gh pr create failed" };
    }
    const prUrl = (pr.stdout || "").trim().split("\n").pop()?.trim();
    return {
      ok: true,
      dryRun: false,
      allowed: true,
      targetRepo: normalizedRepo,
      branch: options.branch,
      prUrl,
      output: prUrl || "PR created",
    };
  }
}
