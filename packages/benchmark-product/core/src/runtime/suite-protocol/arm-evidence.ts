// SPDX-License-Identifier: Apache-2.0

/** The Harbor or Pier trials that decide an arm's `leaderboardSubmitReady` (#5267). */
import { join } from "node:path";
import { harborTrialConfigProjection, type SuiteEvidenceTree } from "@colophon-claims/check";
import type { MatrixRecord } from "@jinn-network/benchmarking-records";
import { harborArmJobsDir } from "../harbor/arm-job.js";
import { harborArmFollowUpJobName, harborArmJobName } from "../harbor/launcher.js";
import { readHarborDispatchArchiveFor, type HarborDispatchArchive } from "../harbor/venue.js";
import { suiteEvidenceTreeFromDirectory } from "./run-complete.js";

type MatrixCell = MatrixRecord["cells"][number];

export interface HarborArmEvidenceInput {
  readonly workspaceDir: string;
  readonly runSha256: string;
  readonly armId: string;
  readonly matrix: MatrixRecord;
  /** Whether the run's results came from `run import`, which dispatched no cell. */
  readonly imported: boolean;
  /** Leaves out trials that ran in a follow-up job: what a package holding only the arm's planned
   * job can show. */
  readonly plannedJobOnly?: boolean;
}

/** The archive the provisioner sealed when it harvested the dispatch this cell's Matrix entry
 * accounts, or `undefined` when none binds that dispatch, Submission and Attempt. */
function finalDispatchArchive(input: HarborArmEvidenceInput, cell: MatrixCell): HarborDispatchArchive | undefined {
  if (cell.dispatches === 0 || cell.submission === undefined) return undefined;
  try {
    const { archive } = readHarborDispatchArchiveFor(input.workspaceDir, {
      runSha256: input.runSha256,
      cellKey: cell.cellKey,
      dispatchIndex: cell.dispatches,
      submissionSha256: cell.submission.replace(/^sha256:/u, ""),
    });
    return archive.lineage.attemptUri === cell.attempt ? archive : undefined;
  } catch {
    // The cell then has no trial here, so if it is judged the arm is not ready.
    return undefined;
  }
}

/** The one trial directory an archive holds: the directory the provisioner harvested. */
function archivedTrialDirectory(archive: HarborDispatchArchive): string | undefined {
  const paths = new Set(archive.nativeArtifacts.map((artifact) => artifact.path));
  const directories = [...paths].flatMap((path) => {
    const directory = /^([^/]+)\/config\.json$/u.exec(path)?.[1];
    return directory !== undefined && paths.has(`${directory}/result.json`) ? [directory] : [];
  });
  return directories.length === 1 ? directories[0] : undefined;
}

/** One cell's trial, by the directory it has in the arm's evidence tree. */
function cellTrial(input: HarborArmEvidenceInput, cell: MatrixCell): { readonly directory: string; readonly tree: SuiteEvidenceTree } | undefined {
  const archive = finalDispatchArchive(input, cell);
  const trial = archive === undefined ? undefined : archivedTrialDirectory(archive);
  if (archive === undefined || trial === undefined) return undefined;
  const { jobName } = archive.harbor;
  const { submissionSha256, dispatchIndex } = archive.lineage;
  const planned = jobName === harborArmJobName(input.runSha256, input.armId);
  if (!planned && (
    input.plannedJobOnly === true
    || dispatchIndex < 2
    || jobName !== harborArmFollowUpJobName(input.runSha256, input.armId, submissionSha256, dispatchIndex)
  )) return undefined;
  const onDisk = suiteEvidenceTreeFromDirectory(join(harborArmJobsDir(input.workspaceDir, input.runSha256), jobName, trial));
  return {
    // Two jobs can each hold a directory of one name, so a follow-up's is named by its job as well.
    directory: planned ? trial : `${jobName}__${trial}`,
    tree: {
      paths: onDisk.paths,
      read: (path) => path === "config.json" ? numberedTrialConfig(onDisk.read(path), cell.replicate) : onDisk.read(path),
    },
  };
}

/** A trial `config.json` as the flag reads it, numbered with the attempt its cell was judged as. */
function numberedTrialConfig(bytes: Uint8Array | undefined, attempt: number): Uint8Array | undefined {
  const projected = harborTrialConfigProjection(bytes);
  if (projected === undefined) return undefined;
  const config = JSON.parse(new TextDecoder().decode(projected)) as Record<string, unknown>;
  return new TextEncoder().encode(JSON.stringify({ ...config, attempt }));
}

/**
 * The evidence tree `leaderboardSubmitReady` is decided on for one arm, and that a bundle carries.
 *
 * Harbor 0.21 numbers no attempt. In a run this product drove, the observer numbered each task's
 * trials in the order it met them, and each cell was judged on the trial it was mapped to, or on its
 * follow-up job's trial. Numbering the directories again, in the code-point order a reader uses for
 * unnumbered ones, can swap a judged cell's trial for another cell's. So the tree holds each
 * cell's own trial, found through the dispatch archive sealed when it was harvested, with a
 * `config.json` that states the attempt. A trial a replacement superseded decided no cell, and is
 * left out. An imported run has no dispatches: `run import` numbered its trials in code-point order,
 * and the retained job is read as it is.
 */
export function harborArmEvidenceTree(input: HarborArmEvidenceInput): SuiteEvidenceTree {
  if (input.imported) {
    return suiteEvidenceTreeFromDirectory(
      join(harborArmJobsDir(input.workspaceDir, input.runSha256), harborArmJobName(input.runSha256, input.armId)),
    );
  }
  let trials: ReadonlyMap<string, SuiteEvidenceTree> | undefined;
  const byDirectory = (): ReadonlyMap<string, SuiteEvidenceTree> => trials ??= new Map(
    input.matrix.cells
      .filter((cell) => cell.armId === input.armId)
      .flatMap((cell) => {
        const trial = cellTrial(input, cell);
        return trial === undefined ? [] : [[trial.directory, trial.tree] as const];
      }),
  );
  return {
    paths: () => [...byDirectory()].flatMap(([directory, tree]) => tree.paths().map((path) => `${directory}/${path}`)),
    read: (path) => {
      const slash = path.indexOf("/");
      return slash < 0 ? undefined : byDirectory().get(path.slice(0, slash))?.read(path.slice(slash + 1));
    },
  };
}
