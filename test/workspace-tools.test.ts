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

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { FORK_REPO, SELF_REPO, UPSTREAM_REPO } from "../src/fork-pr-reviewer.ts";
import {
  CodingWorkspaceTools,
  WorkspaceToolbeltExtensions,
  buildDeliverablePrBody,
} from "../src/workspace-tools.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("CodingWorkspaceTools supports full CRUD/search/move lifecycle inside jailed package", () => {
  const dir = makeTempDir("cf-ws-");
  try {
    fs.mkdirSync(path.join(dir, "packages/agents/src"), { recursive: true });
    const tools = new CodingWorkspaceTools(dir, {
      allowedPackagePrefix: "packages/agents/src",
    });

    const created = tools.createFile(
      "packages/agents/src/helper.ts",
      "export function greet(name: string): string { return `hi ${name}`; }\n",
    );
    assert.equal(created.ok, true, created.output);

    const listed = tools.listFiles("packages/agents/src");
    assert.equal(listed.ok, true);
    assert.ok(listed.output.includes("packages/agents/src/helper.ts"));

    const found = tools.searchCode("greet");
    assert.equal(found.ok, true);
    assert.ok(found.output.includes("helper.ts:1:"));

    const read = tools.readFile("packages/agents/src/helper.ts", 1, 5);
    assert.equal(read.ok, true);
    assert.ok(read.output.includes("1: export function greet"));

    const edited = tools.editFile("packages/agents/src/helper.ts", "hi ", "hello ");
    assert.equal(edited.ok, true, edited.output);

    const moved = tools.moveFile("packages/agents/src/helper.ts", "packages/agents/src/greeting.ts");
    assert.equal(moved.ok, true, moved.output);

    const deleted = tools.deleteFile("packages/agents/src/greeting.ts");
    assert.equal(deleted.ok, true, deleted.output);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CodingWorkspaceTools enforces path jail, hibernation guard, protected hubs, and barrel-cycle guard", () => {
  const dir = makeTempDir("cf-ws-guard-");
  try {
    fs.mkdirSync(path.join(dir, "packages/agents/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages/agents/src/index.ts"),
      "export { leaf } from './leaf.ts';\n",
    );
    fs.writeFileSync(
      path.join(dir, "packages/agents/src/leaf.ts"),
      "export const leaf = 1;\n",
    );

    const tools = new CodingWorkspaceTools(dir, {
      allowedPackagePrefix: "packages/agents/src",
      baselineBarrelCycles: 0,
    });

    // Path escape & outside-package scope
    assert.equal(tools.readFile("../../etc/passwd").ok, false);
    assert.equal(tools.createFile("README.md", "nope").ok, false);

    // Protected hub deletion blocked
    assert.equal(tools.deleteFile("packages/agents/src/index.ts").ok, false);

    // Eager Agent constructor this.messages read blocked
    const hibFail = tools.createFile(
      "packages/agents/src/bad-agent.ts",
      "export class BadAgent extends Agent { constructor() { super(); console.log(this.messages.length); } }\n",
    );
    assert.equal(hibFail.ok, false);
    assert.ok(hibFail.output.includes("HIBERNATION GUARD"));

    // Barrel cycle introduction rejected and rolled back
    const cycleFail = tools.editFile(
      "packages/agents/src/leaf.ts",
      "export const leaf = 1;",
      "import { leaf as self } from './index.ts';\nexport const leaf = self;",
    );
    assert.equal(cycleFail.ok, false);
    assert.ok(cycleFail.output.includes("BARREL/CYCLE GUARD"));
    assert.equal(
      fs.readFileSync(path.join(dir, "packages/agents/src/leaf.ts"), "utf8"),
      "export const leaf = 1;\n",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkspaceToolbeltExtensions enforces exact command allowlist, parses issues read-only, and blocks upstream PRs", async () => {
  const dir = makeTempDir("cf-ws-ext-");
  try {
    const tools = new CodingWorkspaceTools(dir);
    const ext = new WorkspaceToolbeltExtensions(tools);

    // writeFile creates and overwrites with guards
    const w1 = tools.writeFile("src/example.ts", "export const x = 1;\n");
    assert.equal(w1.ok, true, w1.output);
    const w2 = tools.writeFile("src/example.ts", "export const x = 2;\n");
    assert.equal(w2.ok, true, w2.output);
    assert.equal(fs.readFileSync(path.join(dir, "src/example.ts"), "utf8"), "export const x = 2;\n");
    assert.equal(
      tools.writeFile(
        "src/bad.ts",
        "export class BadAgent extends Agent { constructor() { super(); return this.messages.length; } }",
      ).ok,
      false,
    );

    // Exact allowlisted command kind runs cleanly
    const okCmd = ext.runBuildAndTest("node:version");
    assert.equal(okCmd.ok, true, okCmd.output);
    assert.equal(okCmd.exitCode, 0);
    assert.ok(okCmd.output.startsWith("v"));

    // Arbitrary binaries/commands are rejected fail-closed
    assert.equal(ext.runBuildAndTest("curl https://example.com").ok, false);
    assert.equal(ext.runBuildAndTest("npx wrangler deploy").ok, false);
    assert.equal(ext.runBuildAndTest("node -e console.log(1)").ok, false);

    // Read-only fetchOpenIssues filters out PR objects cleanly
    const issuesRes = await ext.fetchOpenIssues(UPSTREAM_REPO, {
      limit: 5,
      fetcher: async () =>
        new Response(
          JSON.stringify([
            { number: 4054, title: "seen[] retention", state: "open", html_url: "https://example.com/4054", labels: [{ name: "bug" }] },
            { number: 4057, title: "PR item", state: "open", html_url: "https://example.com/4057", pull_request: {} },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    assert.equal(issuesRes.ok, true);
    assert.equal(issuesRes.issues.length, 1);
    assert.equal(issuesRes.issues[0].number, 4054);
    assert.deepEqual(issuesRes.issues[0].labels, ["bug"]);

    // Deliverable PR body includes 7 Mandatory Axes & 20-Vital Scorecard
    const body = buildDeliverablePrBody({
      targetRepo: FORK_REPO,
      issueRef: "cloudflare/agents#4054",
      branch: "auto/fix-4054",
      title: "fix: compact seen chunks",
      why: "Avoid OOM on large tool-input streams",
      sky: "DeepSeek Flash KV cache >=95%",
      goals: "Drop retained heap",
      rules: "50f/2000L budget",
      gates: "All 12+2+3 pass",
      arch: "Zero new cycles",
      sec: "Zero secrets",
      vitalsBefore: 84.93,
      vitalsAfter: 94.39,
      v05CachePct: 96.31,
      v12CiCachePct: 100.0,
    });
    assert.ok(body.includes("Seven Mandatory Axes"));
    assert.ok(body.includes("20-Vital Scorecard"));
    assert.ok(body.includes("+9.46"));
    assert.ok(body.includes("96.31%"));

    // Upstream cloudflare/agents is ALWAYS refused
    const blockedUpstream = ext.createBranchCommitPr({
      targetRepo: UPSTREAM_REPO,
      branch: "auto/fix-4054",
      commitMessage: "nope",
      title: "nope",
      body,
      dryRun: true,
    });
    assert.equal(blockedUpstream.ok, false);
    assert.equal(blockedUpstream.allowed, false);

    // Owned fork AIKitLLC/agents and self repo are allowed in dryRun
    const forkDry = ext.createBranchCommitPr({
      targetRepo: FORK_REPO,
      branch: "auto/fix-4054",
      commitMessage: "fix",
      title: "fix",
      body,
      dryRun: true,
    });
    assert.equal(forkDry.ok, true);
    assert.equal(forkDry.allowed, true);
    assert.equal(forkDry.dryRun, true);

    const selfDry = ext.createBranchCommitPr({
      targetRepo: SELF_REPO,
      branch: "feat/self-improve",
      commitMessage: "chore",
      title: "chore",
      body,
      dryRun: true,
    });
    assert.equal(selfDry.ok, true);
    assert.equal(selfDry.allowed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
