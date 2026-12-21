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
import { test } from "node:test";
import {
  buildVitalsScorecard,
  evaluateRatchet,
  renderVitalsMarkdown,
  simulatePrefixCacheHitRate,
} from "../src/vitals-ratchet.ts";

test("40-turn KV-prefix cache simulation achieves >= 95% hit rate with read dedup", () => {
  const sim = simulatePrefixCacheHitRate(40);
  assert.equal(sim.turns, 40);
  assert.ok(sim.kvPrefixCacheHitRatePct >= 95.0, `Expected >= 95%, got ${sim.kvPrefixCacheHitRatePct}%`);
  assert.equal(sim.deduplicatedReads, 39);
  assert.ok(sim.savedReadBytes > 0);
});

test("20-vital scorecard weights sum to 1.00 across vitals, axes, and levels", () => {
  const sc = buildVitalsScorecard({ ciCacheHitRatePct: 100.0 });
  assert.equal(sc.vitals.length, 20);
  assert.equal(sc.axis_scores.length, 7);
  assert.equal(sc.level_scores.length, 4);

  const wVitals = Number(sc.vitals.reduce((a, v) => a + v.weight, 0).toFixed(4));
  const wAxes = Number(sc.axis_scores.reduce((a, x) => a + x.weight, 0).toFixed(4));
  const wLevels = Number(sc.level_scores.reduce((a, l) => a + l.weight, 0).toFixed(4));
  assert.equal(wVitals, 1.0);
  assert.equal(wAxes, 1.0);
  assert.equal(wLevels, 1.0);
  assert.ok(sc.kv_prefix_cache_hit_rate_pct >= 95.0);
});

test("evaluateRatchet enforces V05 >= 95%, V12 >= 95%, and non-regression on composite/security", () => {
  const baseline = buildVitalsScorecard({ ciCacheHitRatePct: 100.0 });
  const ok = evaluateRatchet(baseline, baseline, 95.0);
  assert.equal(ok.passed, true);
  assert.ok(renderVitalsMarkdown(baseline, ok).includes("PASS"));

  const lowLlmCache = structuredClone(baseline);
  lowLlmCache.vitals.find((v) => v.id === "V05")!.score = 88.0;
  assert.equal(evaluateRatchet(lowLlmCache, baseline, 95.0).passed, false);

  const lowCiCache = structuredClone(baseline);
  lowCiCache.vitals.find((v) => v.id === "V12")!.score = 80.0;
  assert.equal(evaluateRatchet(lowCiCache, baseline, 95.0).passed, false);

  const lowComposite = structuredClone(baseline);
  lowComposite.composite_score = baseline.composite_score - 1.0;
  assert.equal(evaluateRatchet(lowComposite, baseline, 95.0).passed, false);
});
