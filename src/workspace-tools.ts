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
