// SPDX-License-Identifier: Apache-2.0

/** Exercise publication at the checker's full dataset sizes (#5246). */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  APEX_AGENTS_NOT_LEADERBOARD_READY_LIMITATION,
  DEEPSWE_NOT_LEADERBOARD_READY_LIMITATION,
  SUITE_EVIDENCE_BUNDLE_MEMBER,
  SUITE_LIMITATION_SENTENCES,
  SUITE_NOT_LEADERBOARD_READY_LIMITATION,
  SWE_BENCH_VERIFIED_NOT_LEADERBOARD_READY_LIMITATION,
  SuiteEvidenceIndexSchema,
} from "@colophon-claims/check";
import { TERMINAL_BENCH_21_OFFICIAL_TASKS } from "../intake/terminal-bench-2-1-slate.js";
import { runPublish } from "../operations/publish.js";
import { runReport } from "../operations/report.js";
import { readRunState } from "../run/state.js";
import { APEX_AGENTS_DATASET_TASK_COUNT } from "../runtime/apex-agents/manifest.js";
import * as gitTree from "../runtime/deep-swe-v1.1/git-tree-sha.js";
import { DEEP_SWE_V11_TASK_COUNT, DEEP_SWE_V11_TASKS_TREE_SHA } from "../runtime/deep-swe-v1.1/manifest.js";
import { harborArmJobsDir } from "../runtime/harbor/arm-job.js";
import { harborArmJobName } from "../runtime/harbor/launcher.js";
import { swebenchRunId, writePredictionsJsonl } from "../runtime/swe-bench-verified/launcher.js";
import { SWE_BENCH_VERIFIED_DATASET_INSTANCE_COUNT } from "../runtime/swe-bench-verified/manifest.js";
import { artifactsDir, publicBundlePath } from "../workspace/layout.js";
import {
  importedApexAgentsRun,
  importedDeepSweRun,
  importedSwebenchRun,
  importedTerminalBench21Run,
  retainedHarborTrialDirectory,
  type SuiteRun,
} from "./testing/suite-runs.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bp-full-suite-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
  return path;
}

/** The same locked Run and judged Matrix reach report twice. Only one file differs. */
async function publishBoth(
  run: SuiteRun,
  files: Map<string, string>, // Indexed by the bundle's root and relative path.
  expected: { cells: number; missing: string; limitation: string },
): Promise<void> {
  const { cells, missing, limitation } = expected;
  const { draftId } = run;
  const complete = join(root, "complete");
  cpSync(run.workspaceDir, complete, { recursive: true });
  for (const workspaceDir of [complete, run.workspaceDir]) {
    const ready = workspaceDir === complete;
    if (!ready) {
      unlinkSync(files.get(missing)!);
      files.delete(missing);
    }
    const context = { ...run.context, workspaceDir };
    const reported = await runReport(context, { draftId });
    if (!reported.ok) throw new Error(JSON.stringify(reported.error));
    const claim = reported.result.claimPackage;
    expect(claim.completeness).toMatchObject({ expected: cells, judged: cells, runOutcome: "complete" });
    expect(claim.suiteComparability).toEqual({ executionConformance: true, coverage: "full", leaderboardSubmitReady: ready });
    expect(claim.limitations.filter((line) => SUITE_LIMITATION_SENTENCES.includes(line))).toEqual(ready ? [] : [limitation]);

    // runPublish calls the in-tree verifyPublicBundle on the materialized directory. Its
    // claim-consistency check re-derives both the flag and the exact limitation sentence.
    const published = await runPublish(context, { draftId, includeNativeArtifacts: true });
    if (!published.ok) throw new Error(JSON.stringify(published.error));
    expect(published.result.checks).toContain("claim-consistency");
    const dir = publicBundlePath(workspaceDir, draftId, published.result.bundleIdentity);
    expect(JSON.parse(readFileSync(join(dir, "claim-package.json"), "utf8"))).toEqual(claim);
    const index = SuiteEvidenceIndexSchema.parse(JSON.parse(readFileSync(join(dir, SUITE_EVIDENCE_BUNDLE_MEMBER), "utf8")));
    expect(index.files.map((file) => `${file.root}:${file.path}`)).toEqual([...files.keys()].sort());
  }
}

test("SWE-bench Verified publishes with all harness reports and with one report missing", async () => {
  const datasetSize = SWE_BENCH_VERIFIED_DATASET_INSTANCE_COUNT;
  const run = await importedSwebenchRun(root, { coverage: "full", datasetSize, outcomeFor: () => "graded" });
  const reportRoot = join(artifactsDir(run.workspaceDir), "swebench-harness", run.draftId);
  const rows = ["one", "two"].flatMap((model_name_or_path) => Array.from({ length: datasetSize }, (_, index) => ({
    model_name_or_path, instance_id: `instance-${String(index).padStart(3, "0")}`, model_patch: "fixture patch",
  })));
  const predictions = join(reportRoot, "predictions.jsonl");
  const runId = swebenchRunId(readRunState(run.workspaceDir, run.draftId)!.runSha256!, writePredictionsJsonl(predictions, rows));
  const files = new Map([["swebench-harness:predictions.jsonl", predictions]]);
  for (const { instance_id, model_name_or_path } of rows) {
    const path = `logs/run_evaluation/${runId}/${model_name_or_path}/${instance_id}/report.json`;
    files.set(`swebench-harness:${path}`, writeJson(join(reportRoot, path), { instance_id, resolved: true }));
  }
  await publishBoth(run, files, {
    cells: 2 * datasetSize,
    missing: `swebench-harness:logs/run_evaluation/${runId}/two/instance-499/report.json`,
    limitation: SWE_BENCH_VERIFIED_NOT_LEADERBOARD_READY_LIMITATION,
  });
}, 240_000);

test("APEX-Agents publishes with all Archipelago grades and with one grade missing", async () => {
  const datasetSize = APEX_AGENTS_DATASET_TASK_COUNT;
  const run = await importedApexAgentsRun(root, { coverage: "full", datasetSize, outcomeFor: () => "graded" });
  const reportRoot = join(artifactsDir(run.workspaceDir), "archipelago", run.draftId);
  const files = new Map<string, string>();
  for (let index = 0; index < datasetSize; index++) {
    const task_id = `task_${String(index).padStart(3, "0")}`;
    const path = `output/${task_id}/grades.json`;
    files.set(`archipelago:${path}`, writeJson(join(reportRoot, path), { task_id, passed: true }));
  }
  await publishBoth(run, files, {
    cells: 2 * datasetSize,
    missing: "archipelago:output/task_479/grades.json",
    limitation: APEX_AGENTS_NOT_LEADERBOARD_READY_LIMITATION,
  });
}, 240_000);

function retainedJob(run: SuiteRun, armId: string): string {
  const sha = readRunState(run.workspaceDir, run.draftId)!.runSha256!;
  return join(harborArmJobsDir(run.workspaceDir, sha), harborArmJobName(sha, armId));
}

test("DeepSWE v1.1 publishes with every judged Pier reward and with one reward missing", async () => {
  // Synthetic task packages cannot hash to the upstream tasks/ tree. Supply only that identity
  // during fixture selection. Neither report nor the checker gets a different pin or size.
  const tree = vi.spyOn(gitTree, "computeGitTreeSha").mockReturnValueOnce(DEEP_SWE_V11_TASKS_TREE_SHA);
  const run = await importedDeepSweRun(root).finally(() => tree.mockRestore());
  const files = new Map<string, string>();
  for (const armId of ["one", "two"]) {
    const job = retainedJob(run, armId);
    for (let index = 0; index < DEEP_SWE_V11_TASK_COUNT; index++) {
      const name = `task-${String(index).padStart(3, "0")}`;
      for (let attempt = 1; attempt <= 4; attempt++) {
        const trial = `${name}__${attempt}`;
        for (const [file, contents] of [
          ["config.json", { task: { name }, attempt }],
          ["agent/trajectory.json", { schema: "ATIF", trial, armId }],
          ["verifier/reward.json", { reward: 1 }],
        ] as const) {
          const path = `${trial}/${file}`;
          files.set(`harbor-job/${armId}:${path}`, writeJson(join(job, path), contents));
        }
      }
    }
  }
  await publishBoth(run, files, {
    cells: 2 * DEEP_SWE_V11_TASK_COUNT * 4,
    missing: "harbor-job/two:task-112__4/verifier/reward.json",
    limitation: DEEPSWE_NOT_LEADERBOARD_READY_LIMITATION,
  });
}, 240_000);

test("Terminal-Bench 2.1 publishes all judged trials and flags a missing ATIF trajectory", async () => {
  const run = await importedTerminalBench21Run(root);
  const files = new Map<string, string>();
  for (const armId of ["one", "two"]) {
    const job = retainedJob(run, armId);
    for (const { name, ref } of TERMINAL_BENCH_21_OFFICIAL_TASKS) {
      for (let attempt = 1; attempt <= 5; attempt++) {
        const trial = retainedHarborTrialDirectory(name, attempt);
        for (const [file, contents] of [
          ["config.json", { task: { name: `terminal-bench/${name}`, ref } }],
          ["agent/trajectory.json", { schema: "ATIF", trial, armId }],
        ] as const) {
          const path = `${trial}/${file}`;
          files.set(`harbor-job/${armId}:${path}`, writeJson(join(job, path), contents));
        }
      }
    }
  }
  const trial = retainedHarborTrialDirectory(TERMINAL_BENCH_21_OFFICIAL_TASKS[0].name, 3);
  await publishBoth(run, files, {
    cells: 2 * TERMINAL_BENCH_21_OFFICIAL_TASKS.length * 5,
    missing: `harbor-job/two:${trial}/agent/trajectory.json`,
    limitation: SUITE_NOT_LEADERBOARD_READY_LIMITATION,
  });
}, 240_000);
