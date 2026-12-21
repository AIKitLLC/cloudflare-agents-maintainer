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

import fs from "node:fs";
import path from "node:path";

export type SymbolKind =
  | "file"
  | "class"
  | "interface"
  | "type"
  | "function"
  | "const";

export interface TsSymbolNode {
  id: string;
  name: string;
  kind: SymbolKind;
  path: string;
  line: number;
  exported: boolean;
  fanIn: number;
  fanOut: number;
}

export interface TsImportEdge {
  fromPath: string;
  toPath: string;
  line: number;
  kind: "import" | "re-export" | "dynamic-import" | "type-import";
  specifiers: string[];
  rawSpecifier: string;
}

export interface BarrelCycle {
  cycle: string[];
  involvesBarrel: boolean;
}

export interface DeadExport {
  path: string;
  name: string;
  kind: SymbolKind;
  line: number;
}

export interface TsCodeGraph {
  rootDir: string;
  files: string[];
  nodes: TsSymbolNode[];
  edges: TsImportEdge[];
  barrelCycles: BarrelCycle[];
  runtimeCycles: BarrelCycle[];
  deadExports: DeadExport[];
  maxFanOut: number;
}

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs"]);
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs"];
const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".turbo",
  "coverage",
  ".dogfood-venv",
  "__pycache__",
  ".runtime-cache",
]);

const TEST_DIRS = new Set([
  "test",
  "tests",
  "__tests__",
  "e2e-tests",
  "browser-tests",
  "fixtures",
]);

const TEST_FILE_PATTERN = /\.(test|spec)\.[cm]?[jt]sx?$/;

function toPosixRelative(rootDir: string, filePath: string): string {
  return path.relative(rootDir, filePath).split(path.sep).join("/");
}

/**
 * Replaces comments with spaces (preserving newlines so 1-based line numbers remain exact)
 * so import/export regex scanning never picks up commented-out code.
 */
export function stripCommentsPreservingLines(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  let state: "code" | "single" | "double" | "template" | "line-comment" | "block-comment" = "code";

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : "";

    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line-comment";
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block-comment";
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = "single";
      } else if (ch === '"') {
        state = "double";
      } else if (ch === "`") {
        state = "template";
      }
      out += ch;
      i += 1;
      continue;
    }

    if (state === "line-comment") {
      if (ch === "\n") {
        state = "code";
        out += "\n";
      } else {
        out += " ";
      }
      i += 1;
      continue;
    }

    if (state === "block-comment") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        i += 2;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }

    // String / template literals: preserve escaped chars and quotes verbatim
    if (ch === "\\" && i + 1 < len) {
      out += ch + next;
      i += 2;
      continue;
    }
    if (
      (state === "single" && ch === "'") ||
      (state === "double" && ch === '"') ||
      (state === "template" && ch === "`")
    ) {
      state = "code";
    }
    out += ch;
    i += 1;
  }

  return out;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") {
      line += 1;
    }
  }
  return line;
}

function parseImportSpecifiers(clause: string): string[] {
  const names: string[] = [];
  const trimmed = clause.trim();
  if (!trimmed) return names;

  if (trimmed === "*") {
    return ["*"];
  }
  const starAs = trimmed.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/);
  if (starAs) {
    return [starAs[1]];
  }

  const braceStart = trimmed.indexOf("{");
  const braceEnd = trimmed.lastIndexOf("}");
  if (braceStart >= 0 && braceEnd > braceStart) {
    const before = trimmed.slice(0, braceStart).replace(/,\s*$/, "").trim();
    if (before) {
      names.push(before.replace(/^type\s+/, "").trim());
    }
    const inner = trimmed.slice(braceStart + 1, braceEnd);
    for (const part of inner.split(",")) {
      const cleaned = part.trim().replace(/^type\s+/, "").trim();
      if (!cleaned) continue;
      const [original] = cleaned.split(/\s+as\s+/);
      if (original && original.trim()) {
        names.push(original.trim());
      }
    }
    return names;
  }

  const defaultName = trimmed.split(",")[0]?.trim();
  if (defaultName) {
    names.push(defaultName);
  }
  return names;
}

function resolveRelativeModule(
  rootDir: string,
  fromAbsPath: string,
  specifier: string,
  fileSet: Set<string>,
): string | null {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
    return null;
  }
  const base = specifier.startsWith(".")
    ? path.resolve(path.dirname(fromAbsPath), specifier)
    : path.resolve(rootDir, specifier.slice(1));

  const candidates: string[] = [base];
  const ext = path.extname(base);
  if (ext === ".js" || ext === ".jsx" || ext === ".mjs") {
    const stem = base.slice(0, -ext.length);
    for (const candidateExt of RESOLVE_EXTENSIONS) {
      candidates.push(stem + candidateExt);
    }
  } else if (!SOURCE_EXTENSIONS.has(ext)) {
    for (const candidateExt of RESOLVE_EXTENSIONS) {
      candidates.push(base + candidateExt);
    }
  }
  for (const candidateExt of RESOLVE_EXTENSIONS) {
    candidates.push(path.join(base, `index${candidateExt}`));
  }

  for (const candidate of candidates) {
    const rel = toPosixRelative(rootDir, candidate);
    if (fileSet.has(rel)) {
      return rel;
    }
  }
  return null;
}

export function collectSourceFiles(
  rootDir: string,
  maxFiles = 1500,
  options?: { excludeTests?: boolean },
): string[] {
  const absRoot = path.resolve(rootDir);
  const excludeTests = options?.excludeTests ?? false;
  const results: string[] = [];

  function walk(current: string): void {
    if (results.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (excludeTests && entry.isDirectory() && TEST_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name);
        if (SOURCE_EXTENSIONS.has(ext) && !entry.name.endsWith(".d.ts")) {
          if (excludeTests && TEST_FILE_PATTERN.test(entry.name)) continue;
          results.push(full);
        }
      }
    }
  }

  walk(absRoot);
  return results;
}

function findDirectedCycles(
  nodes: string[],
  adjacency: Map<string, Set<string>>,
): BarrelCycle[] {
  const indexMap = new Map<string, number>();
  const lowLink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];
  let nextIndex = 0;

  function strongConnect(v: string): void {
    indexMap.set(v, nextIndex);
    lowLink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = adjacency.get(v);
    if (neighbors) {
      for (const w of neighbors) {
        if (!indexMap.has(w)) {
          strongConnect(w);
          lowLink.set(v, Math.min(lowLink.get(v)!, lowLink.get(w)!));
        } else if (onStack.has(w)) {
          lowLink.set(v, Math.min(lowLink.get(v)!, indexMap.get(w)!));
        }
      }
    }

    if (lowLink.get(v) === indexMap.get(v)) {
      const comp: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) {
        comp.sort();
        sccs.push(comp);
      } else if (comp.length === 1 && adjacency.get(v)?.has(v)) {
        sccs.push(comp);
      }
    }
  }

  for (const node of [...nodes].sort()) {
    if (!indexMap.has(node)) {
      strongConnect(node);
    }
  }

  return sccs.map((cycle) => ({
    cycle,
    involvesBarrel: cycle.some((file) => /(^|\/)index\.[cm]?[jt]sx?$/.test(file)),
  }));
}

export function extractTsCodeGraph(
  rootDir: string,
  options?: { maxFiles?: number; excludeTests?: boolean },
): TsCodeGraph {
  const absRoot = path.resolve(rootDir);
  const absFiles = collectSourceFiles(absRoot, options?.maxFiles ?? 1500, {
    excludeTests: options?.excludeTests ?? false,
  });
  const relFiles = absFiles.map((f) => toPosixRelative(absRoot, f));
  const fileSet = new Set(relFiles);

  const nodes: TsSymbolNode[] = [];
  const edges: TsImportEdge[] = [];
  const nodeById = new Map<string, TsSymbolNode>();

  const declPattern =
    /^[ \t]*(export\s+)?(default\s+)?(async\s+|abstract\s+)?(class|interface|type|function|const)\s+([A-Za-z_$][\w$]*)/gm;
  const importPattern =
    /^[ \t]*import\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/gm;
  const sideEffectImportPattern =
    /^[ \t]*import\s+["']([^"']+)["']/gm;
  const reExportPattern =
    /^[ \t]*export\s+(type\s+)?(\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/gm;
  const dynamicImportPattern =
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

  const referencedByFile = new Map<string, Set<string>>();
  const barrelReExportedFiles = new Set<string>();

  for (const absPath of absFiles) {
    const relPath = toPosixRelative(absRoot, absPath);
    let raw = "";
    try {
      raw = fs.readFileSync(absPath, "utf8");
    } catch {
      continue;
    }
    const cleaned = stripCommentsPreservingLines(raw);

    const fileNode: TsSymbolNode = {
      id: `file:${relPath}`,
      name: path.basename(relPath),
      kind: "file",
      path: relPath,
      line: 1,
      exported: true,
      fanIn: 0,
      fanOut: 0,
    };
    nodes.push(fileNode);
    nodeById.set(fileNode.id, fileNode);

    declPattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = declPattern.exec(cleaned)) !== null) {
      const exported = Boolean(m[1]);
      const kind = m[4] as SymbolKind;
      const name = m[5];
      const line = lineNumberAt(cleaned, m.index);
      const id = `${relPath}:${line}:${name}`;
      const sym: TsSymbolNode = {
        id,
        name,
        kind,
        path: relPath,
        line,
        exported,
        fanIn: 0,
        fanOut: 0,
      };
      nodes.push(sym);
      nodeById.set(id, sym);
    }

    const recordEdge = (
      specifier: string,
      index: number,
      kind: TsImportEdge["kind"],
      specifiers: string[],
    ): void => {
      const resolved = resolveRelativeModule(absRoot, absPath, specifier, fileSet);
      if (!resolved) return;
      edges.push({
        fromPath: relPath,
        toPath: resolved,
        line: lineNumberAt(cleaned, index),
        kind,
        specifiers,
        rawSpecifier: specifier,
      });
      if (!referencedByFile.has(resolved)) {
        referencedByFile.set(resolved, new Set());
      }
      for (const spec of specifiers) {
        referencedByFile.get(resolved)!.add(spec);
      }
      if (kind === "re-export" && specifiers.includes("*")) {
        barrelReExportedFiles.add(resolved);
      }
    };

    importPattern.lastIndex = 0;
    while ((m = importPattern.exec(cleaned)) !== null) {
      const isTypeOnly = Boolean(m[1]);
      const specs = parseImportSpecifiers(m[2] ?? "");
      recordEdge(m[3], m.index, isTypeOnly ? "type-import" : "import", specs);
    }

    sideEffectImportPattern.lastIndex = 0;
    while ((m = sideEffectImportPattern.exec(cleaned)) !== null) {
      recordEdge(m[1], m.index, "import", ["*"]);
    }

    reExportPattern.lastIndex = 0;
    while ((m = reExportPattern.exec(cleaned)) !== null) {
      const isTypeOnly = Boolean(m[1]);
      const specs = parseImportSpecifiers(m[2] ?? "");
      recordEdge(m[3], m.index, isTypeOnly ? "type-import" : "re-export", specs);
    }

    dynamicImportPattern.lastIndex = 0;
    while ((m = dynamicImportPattern.exec(cleaned)) !== null) {
      recordEdge(m[1], m.index, "dynamic-import", ["*"]);
    }
  }

  // Compute fan-in/fan-out and cycle graphs
  const allAdj = new Map<string, Set<string>>();
  const runtimeAdj = new Map<string, Set<string>>();
  const reExportAdj = new Map<string, Set<string>>();

  for (const rel of relFiles) {
    allAdj.set(rel, new Set());
    runtimeAdj.set(rel, new Set());
    reExportAdj.set(rel, new Set());
  }

  for (const edge of edges) {
    allAdj.get(edge.fromPath)?.add(edge.toPath);
    if (edge.kind !== "type-import") {
      runtimeAdj.get(edge.fromPath)?.add(edge.toPath);
    }
    if (edge.kind === "re-export") {
      reExportAdj.get(edge.fromPath)?.add(edge.toPath);
    }
  }

  let maxFanOut = 0;
  const fanInCount = new Map<string, number>();
  for (const [from, targets] of runtimeAdj.entries()) {
    const fileNode = nodeById.get(`file:${from}`);
    if (fileNode) {
      fileNode.fanOut = targets.size;
      if (targets.size > maxFanOut) {
        maxFanOut = targets.size;
      }
    }
    for (const target of targets) {
      fanInCount.set(target, (fanInCount.get(target) ?? 0) + 1);
    }
  }
  for (const [target, count] of fanInCount.entries()) {
    const fileNode = nodeById.get(`file:${target}`);
    if (fileNode) {
      fileNode.fanIn = count;
    }
  }

  const runtimeCycles = findDirectedCycles(relFiles, runtimeAdj);
  const allCycles = findDirectedCycles(relFiles, allAdj);
  const barrelCycles = allCycles.filter(
    (c) =>
      c.involvesBarrel ||
      c.cycle.some((f) => (reExportAdj.get(f)?.size ?? 0) > 0),
  );

  // Dead export heuristic (non-entry, non-test exported declarations never referenced elsewhere)
  const deadExports: DeadExport[] = [];
  for (const sym of nodes) {
    if (sym.kind === "file" || !sym.exported) continue;
    if (/(^|\/)(index|main)\.[cm]?[jt]sx?$/.test(sym.path)) continue;
    if (/(^|\/)(test|tests|__tests__)\/|\.test\.[cm]?[jt]sx?$/.test(sym.path)) continue;
    if (barrelReExportedFiles.has(sym.path)) continue;
    const refs = referencedByFile.get(sym.path);
    if (!refs || (!refs.has("*") && !refs.has(sym.name))) {
      deadExports.push({
        path: sym.path,
        name: sym.name,
        kind: sym.kind,
        line: sym.line,
      });
    }
  }

  return {
    rootDir: absRoot,
    files: relFiles,
    nodes,
    edges,
    barrelCycles,
    runtimeCycles,
    deadExports,
    maxFanOut,
  };
}
