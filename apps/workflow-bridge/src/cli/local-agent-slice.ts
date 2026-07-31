import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ContextKernel } from "@gamestudioflow/context-kernel";
import {
  LocalAgentRuntime,
  ScriptedProvider,
} from "@gamestudioflow/local-agent-runtime";

import { ContentAddressedArtifactStore } from "../application/agent-runs/artifact-store.js";
import { createAgentRunContextManifest } from "../application/agent-runs/context.js";
import { gitMetadataText } from "../application/agent-runs/git-worktree.js";
import { HostAgentWorkspaceBoundary } from "../application/agent-runs/workspace-boundary.js";
import {
  LOCAL_AGENT_ADAPTER_ID,
  LocalAgentRunCoordinator,
} from "../integrations/local-agent/run-coordinator.js";

interface Arguments {
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly workspaceRoot: string;
  readonly controlRoot: string;
  readonly kernelDatabase: string;
  readonly runtimeDatabase: string;
  readonly artifactDirectory: string;
  readonly proposalId: string;
  readonly title: string;
  readonly instruction: string;
  readonly scenario: "text" | "edit";
  readonly timeoutMs: number;
  readonly editPath?: string;
  readonly oldText?: string;
  readonly newText?: string;
}

export interface LocalAgentSlicePathInput {
  readonly workspaceRoot: string;
  readonly controlRoot: string;
  readonly worktreePath: string;
  readonly kernelDatabase: string;
  readonly runtimeDatabase: string;
  readonly artifactDirectory: string;
}

export interface ValidatedLocalAgentSlicePaths {
  readonly worktreePath: string;
  readonly kernelDatabase: string;
  readonly runtimeDatabase: string;
  readonly artifactDirectory: string;
}

function usage(): never {
  throw new Error([
    "Usage: node --import tsx src/cli/local-agent-slice.ts",
    "  --repo PATH --worktree PATH --workspace-root PATH --control-root PATH",
    "  --kernel-db PATH --runtime-db PATH --artifacts PATH",
    "  --scenario text|edit [--instruction TEXT] [--timeout-ms N]",
    "  [--proposal-id ID] [--title TEXT]",
    "  edit only: --edit-path RELATIVE --old-text TEXT --new-text TEXT",
  ].join("\n"));
}

function positiveInteger(value: string | undefined, name: string): number {
  if (value === undefined) usage();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function parse(argv: readonly string[]): Arguments {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || !flag.startsWith("--") || value === undefined) {
      usage();
    }
    if (values.has(flag)) throw new Error(`Duplicate argument: ${flag}`);
    values.set(flag, value);
  }
  const required = (name: string): string => {
    const value = values.get(name);
    if (value === undefined || value.trim() === "") usage();
    return value;
  };
  const scenario = required("--scenario");
  if (scenario !== "text" && scenario !== "edit") {
    throw new Error("--scenario must be text or edit");
  }
  const editPath = values.get("--edit-path");
  const oldText = values.get("--old-text");
  const newText = values.get("--new-text");
  if (
    scenario === "edit" &&
    (editPath === undefined || oldText === undefined || newText === undefined)
  ) {
    throw new Error("edit scenario requires --edit-path, --old-text, and --new-text");
  }
  const stamp = new Date().toISOString().replaceAll(/[-:.TZ]/g, "");
  return {
    repositoryPath: path.resolve(required("--repo")),
    worktreePath: path.resolve(required("--worktree")),
    workspaceRoot: path.resolve(required("--workspace-root")),
    controlRoot: path.resolve(required("--control-root")),
    kernelDatabase: path.resolve(required("--kernel-db")),
    runtimeDatabase: path.resolve(required("--runtime-db")),
    artifactDirectory: path.resolve(required("--artifacts")),
    proposalId: values.get("--proposal-id") ?? `PROP-LOCAL-${stamp}`,
    title: values.get("--title") ?? "Local Agent Runtime spike",
    instruction:
      values.get("--instruction") ??
      (scenario === "text"
        ? "Summarize the repository fixture without changing files."
        : "Apply the exact requested tracked-file replacement."),
    scenario,
    timeoutMs: positiveInteger(values.get("--timeout-ms") ?? "30000", "--timeout-ms"),
    ...(editPath === undefined ? {} : { editPath }),
    ...(oldText === undefined ? {} : { oldText }),
    ...(newText === undefined ? {} : { newText }),
  };
}

function strictDescendant(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function descendantOrSelf(candidate: string, root: string): boolean {
  return candidate === root || strictDescendant(candidate, root);
}

function metadataIfPresent(candidate: string): Stats | undefined {
  try {
    return lstatSync(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function nearestExistingAncestor(candidate: string): {
  readonly path: string;
  readonly metadata: Stats;
} {
  let current = candidate;
  for (;;) {
    const metadata = metadataIfPresent(current);
    if (metadata !== undefined) return { path: current, metadata };
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`Cannot resolve an existing ancestor for ${candidate}`);
    }
    current = parent;
  }
}

function canonicalExistingRoot(candidate: string, label: string): string {
  if (!path.isAbsolute(candidate)) {
    throw new Error(`${label} must be an absolute path`);
  }
  const resolved = path.resolve(candidate);
  let canonical: string;
  let metadata: Stats;
  try {
    canonical = realpathSync.native(resolved);
    metadata = lstatSync(resolved);
  } catch {
    throw new Error(`${label} must be an existing directory`);
  }
  if (!metadata.isDirectory()) {
    throw new Error(`${label} must be an existing directory`);
  }
  if (canonical !== resolved) {
    throw new Error(`${label} must not use a symlink alias`);
  }
  return canonical;
}

function validateNearestAncestor(
  candidate: string,
  root: string,
  label: string,
): Stats | undefined {
  const targetMetadata = metadataIfPresent(candidate);
  const nearest = nearestExistingAncestor(candidate);
  let canonicalAncestor: string;
  try {
    canonicalAncestor = realpathSync.native(nearest.path);
  } catch {
    throw new Error(`${label} has an unreadable or dangling ancestor`);
  }
  if (canonicalAncestor !== nearest.path) {
    throw new Error(`${label} must not traverse a symlink ancestor`);
  }
  if (!descendantOrSelf(canonicalAncestor, root)) {
    throw new Error(`${label} existing ancestor escapes its allowed root`);
  }
  if (nearest.path !== candidate && !nearest.metadata.isDirectory()) {
    throw new Error(`${label} existing ancestor must be a directory`);
  }
  return targetMetadata;
}

function validateControlledPath(
  candidate: string,
  controlRoot: string,
  label: string,
  kind: "file" | "directory",
): string {
  if (!path.isAbsolute(candidate)) {
    throw new Error(`${label} must be an absolute path`);
  }
  const resolved = path.resolve(candidate);
  if (!strictDescendant(resolved, controlRoot)) {
    throw new Error(`${label} must be a strict descendant of control root`);
  }
  const metadata = validateNearestAncestor(resolved, controlRoot, label);
  if (
    metadata !== undefined &&
    (kind === "file" ? !metadata.isFile() : !metadata.isDirectory())
  ) {
    throw new Error(`${label} must be a ${kind}`);
  }
  return resolved;
}

/**
 * Performs the complete lexical and canonical path preflight without creating
 * files or directories. Callers must use only the returned paths after this
 * succeeds, so an invalid worktree or control artifact cannot leave residue.
 */
export function validateLocalAgentSlicePaths(
  input: LocalAgentSlicePathInput,
): ValidatedLocalAgentSlicePaths {
  const workspaceRoot = canonicalExistingRoot(
    input.workspaceRoot,
    "Local Agent workspace root",
  );
  const controlRoot = canonicalExistingRoot(
    input.controlRoot,
    "Local Agent control root",
  );
  const worktreePath = path.resolve(input.worktreePath);
  if (!path.isAbsolute(input.worktreePath)) {
    throw new Error("Local Agent worktree path must be absolute");
  }
  if (!strictDescendant(worktreePath, workspaceRoot)) {
    throw new Error(
      "Local Agent worktree must be a lexical strict descendant of workspace root",
    );
  }
  const worktreeMetadata = validateNearestAncestor(
    worktreePath,
    workspaceRoot,
    "Local Agent worktree",
  );
  if (worktreeMetadata !== undefined) {
    throw new Error(`Refusing to reuse an existing worktree path: ${worktreePath}`);
  }

  const kernelDatabase = validateControlledPath(
    input.kernelDatabase,
    controlRoot,
    "Local Agent kernel database",
    "file",
  );
  const runtimeDatabase = validateControlledPath(
    input.runtimeDatabase,
    controlRoot,
    "Local Agent runtime database",
    "file",
  );
  const artifactDirectory = validateControlledPath(
    input.artifactDirectory,
    controlRoot,
    "Local Agent artifact directory",
    "directory",
  );
  if (kernelDatabase === runtimeDatabase) {
    throw new Error("Local Agent kernel and runtime databases must be distinct");
  }
  return {
    worktreePath,
    kernelDatabase,
    runtimeDatabase,
    artifactDirectory,
  };
}

function createDetachedWorktree(
  repositoryPath: string,
  worktreePath: string,
  baseCommit: string,
): void {
  mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
  execFileSync(
    "git",
    ["-C", repositoryPath, "worktree", "add", "--detach", worktreePath, baseCommit],
    {
      env: {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        LANG: "C",
        LC_ALL: "C",
        PATH: process.env.PATH ?? "/usr/bin:/bin",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

async function main(): Promise<void> {
  const args = parse(process.argv.slice(2));
  const boundary = new HostAgentWorkspaceBoundary(
    args.workspaceRoot,
    args.controlRoot,
  );
  const paths = validateLocalAgentSlicePaths({
    workspaceRoot: boundary.root,
    controlRoot: boundary.controlRoot,
    worktreePath: args.worktreePath,
    kernelDatabase: args.kernelDatabase,
    runtimeDatabase: args.runtimeDatabase,
    artifactDirectory: args.artifactDirectory,
  });
  const repositoryPath = boundary.source(args.repositoryPath);
  const baseCommit = gitMetadataText(repositoryPath, ["rev-parse", "HEAD"]);
  mkdirSync(path.dirname(paths.kernelDatabase), { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(paths.runtimeDatabase), { recursive: true, mode: 0o700 });
  mkdirSync(paths.artifactDirectory, { recursive: true, mode: 0o700 });
  createDetachedWorktree(repositoryPath, paths.worktreePath, baseCommit);

  const scenarios = [
    {
      id: "text",
      steps: [{
        kind: "text" as const,
        text: "The deterministic Local Agent completed the text-only request.",
      }],
    },
    {
      id: "edit",
      steps: [
        {
          kind: "tool" as const,
          name: "replace_exact_text" as const,
          arguments: {
            path: args.editPath ?? "",
            oldText: args.oldText ?? "",
            newText: args.newText ?? "",
          },
        },
        {
          kind: "text" as const,
          text: "Applied the deterministic tracked-file replacement.",
        },
      ],
    },
  ] as const;
  const runtime = new LocalAgentRuntime({
    databaseFile: paths.runtimeDatabase,
    provider: new ScriptedProvider(scenarios),
  });
  const kernel = new ContextKernel(paths.kernelDatabase);
  const coordinator = new LocalAgentRunCoordinator(
    kernel,
    runtime,
    new ContentAddressedArtifactStore(paths.artifactDirectory),
    { workspaceBoundary: boundary },
  );
  try {
    const context = kernel.publishContext(
      args.proposalId,
      createAgentRunContextManifest(
        {
          proposalId: args.proposalId,
          title: args.title,
          instruction: args.instruction,
          repositoryPath,
          metadata: {
            slice: "local-agent-runtime-spike",
            scenario: args.scenario,
          },
        },
        args.workspaceRoot,
        args.controlRoot,
      ),
    );
    const run = kernel.startRun(
      args.proposalId,
      {
        adapterId: LOCAL_AGENT_ADAPTER_ID,
        tool: "scripted-provider",
        profile: "deterministic-fixture",
        model: "deterministic-fixture",
      },
      args.scenario === "text" ? "agent_request" : "implementation",
    );
    const deadlineAt = new Date(Date.now() + args.timeoutMs).toISOString();
    const launched = await coordinator.launch({
      run,
      instruction: args.instruction,
      repositoryPath,
      worktreePath: paths.worktreePath,
      deadlineAt,
      scenario: args.scenario,
    });
    console.info(JSON.stringify({
      event: "local_agent_run_launched",
      proposal_id: args.proposalId,
      context_revision: context.ref.revision,
      context_digest: context.ref.digest,
      run_id: run.runId,
      execution_id: launched.executionId,
      session_id: launched.sessionId,
      turn_id: launched.turnId,
      worktree_path: launched.worktreePath,
    }));
    const outcome = await coordinator.waitForOutcome(run, {
      timeoutMs: args.timeoutMs,
    });
    console.info(JSON.stringify({
      event: "local_agent_outcome_recorded",
      run_id: run.runId,
      outcome_kind: outcome.kind,
      output_id: outcome.output.outputId,
      output_digest: outcome.output.resultDigest,
      candidate: outcome.kind === "candidate",
      promotion_attempted: false,
      ...(outcome.kind === "agent_response" ? { text: outcome.text } : {}),
    }));
  } finally {
    await runtime.close();
    kernel.close();
  }
}

const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(entrypoint)).href
) {
  await main();
}
