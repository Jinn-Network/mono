// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { runPublish } from "../operations/publish.js";
import { runReport } from "../operations/report.js";
import * as comparability from "../runtime/suite-protocol/comparability.js";
import { launchedHarborSuiteRun } from "./testing/suite-runs.js";

test("a DeepSWE Report sealed with the original sentence still verifies in the workspace and public bundle", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "bp-deepswe-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const run = await launchedHarborSuiteRun("deep-swe-v1.1", root);

  // Reproduce the earlier writer only while sealing the Report. Both readers use current code.
  const original = "This run is not a DeepSWE v1.1 leaderboard submission: coverage is not the full official dataset, execution was not protocol-conforming, the Matrix does not account every dataset task × 4 as judged or Pier-error 0, or ATIF trajectories are missing from the retained Pier job.";
  const writer = vi.spyOn(comparability, "suiteLeaderboardLimitation").mockReturnValueOnce(original);
  const reported = await runReport(run.context, { draftId: run.draftId }).finally(() => writer.mockRestore());
  if (!reported.ok) throw new Error(JSON.stringify(reported.error));
  expect(reported.result.claimPackage.limitations).toContain(original);
  expect(reported.result.claimPackage.verification.command).toBe("npx @colophon-claims/check@0.3.0 <bundle-dir>");

  const published = await runPublish(run.context, { draftId: run.draftId, includeNativeArtifacts: true });
  if (!published.ok) throw new Error(JSON.stringify(published.error));
  expect(published.result.checks).toContain("claim-consistency");
}, 240_000);
