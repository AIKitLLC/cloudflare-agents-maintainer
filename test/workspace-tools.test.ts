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
import { CodingWorkspaceTools } from "../src/workspace-tools.ts";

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
