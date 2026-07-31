import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { validateLocalAgentSlicePaths } from "../src/cli/local-agent-slice.ts";

const CLI_PATH = fileURLToPath(
  new URL("../src/cli/local-agent-slice.ts", import.meta.url),
);

interface PathFixture {
  readonly base: string;
  readonly workspaceRoot: string;
  readonly controlRoot: string;
  cleanup(): void;
}

function fixture(): PathFixture {
  const base = mkdtempSync(
    path.join(process.cwd(), ".local-agent-slice-paths-"),
  );
  const workspaceRoot = path.join(base, "workspace");
  mkdirSync(workspaceRoot, { mode: 0o700 });
  const controlRoot = mkdtempSync(
    path.join(path.dirname(process.cwd()), ".local-agent-slice-control-"),
  );
  return {
    base,
    workspaceRoot: realpathSync.native(workspaceRoot),
    controlRoot: realpathSync.native(controlRoot),
    cleanup(): void {
      rmSync(base, { force: true, recursive: true });
      rmSync(controlRoot, { force: true, recursive: true });
    },
  };
}

function validInput(current: PathFixture) {
  return {
    workspaceRoot: current.workspaceRoot,
    controlRoot: current.controlRoot,
    worktreePath: path.join(current.workspaceRoot, "worktrees", "candidate"),
    kernelDatabase: path.join(current.controlRoot, "state", "kernel.sqlite"),
    runtimeDatabase: path.join(current.controlRoot, "state", "runtime.sqlite"),
    artifactDirectory: path.join(current.controlRoot, "artifacts"),
  };
}

test("Local Agent CLI path preflight is read-only for a valid plan", () => {
  const current = fixture();
  try {
    const input = validInput(current);
    assert.deepEqual(validateLocalAgentSlicePaths(input), {
      worktreePath: input.worktreePath,
      kernelDatabase: input.kernelDatabase,
      runtimeDatabase: input.runtimeDatabase,
      artifactDirectory: input.artifactDirectory,
    });
    assert.equal(existsSync(path.dirname(input.worktreePath)), false);
    assert.equal(existsSync(path.dirname(input.kernelDatabase)), false);
    assert.equal(existsSync(input.artifactDirectory), false);
  } finally {
    current.cleanup();
  }
});

test("Local Agent CLI path preflight rejects workspace escapes and symlink ancestors without residue", () => {
  const current = fixture();
  try {
    const input = validInput(current);
    const escapedParent = path.join(current.base, "outside-worktrees");
    assert.throws(
      () => validateLocalAgentSlicePaths({
        ...input,
        worktreePath: path.join(escapedParent, "candidate"),
      }),
      /lexical strict descendant/,
    );
    assert.equal(existsSync(escapedParent), false);

    const symlinkTarget = path.join(current.base, "symlink-target");
    const symlinkAncestor = path.join(current.workspaceRoot, "linked-worktrees");
    mkdirSync(symlinkTarget);
    symlinkSync(symlinkTarget, symlinkAncestor, "dir");
    assert.throws(
      () => validateLocalAgentSlicePaths({
        ...input,
        worktreePath: path.join(symlinkAncestor, "candidate"),
      }),
      /symlink ancestor/,
    );
    assert.equal(existsSync(path.join(symlinkTarget, "candidate")), false);
    assert.equal(existsSync(path.dirname(input.kernelDatabase)), false);
    assert.equal(existsSync(input.artifactDirectory), false);
  } finally {
    current.cleanup();
  }
});

test("Local Agent CLI path preflight confines databases and artifacts to the canonical control root", () => {
  const current = fixture();
  try {
    const input = validInput(current);
    const outsideControl = path.join(current.base, "outside-control");
    assert.throws(
      () => validateLocalAgentSlicePaths({
        ...input,
        runtimeDatabase: path.join(outsideControl, "runtime.sqlite"),
      }),
      /strict descendant of control root/,
    );
    assert.equal(existsSync(outsideControl), false);

    const symlinkTarget = path.join(current.base, "control-target");
    const symlinkAncestor = path.join(current.controlRoot, "linked-state");
    mkdirSync(symlinkTarget);
    symlinkSync(symlinkTarget, symlinkAncestor, "dir");
    assert.throws(
      () => validateLocalAgentSlicePaths({
        ...input,
        runtimeDatabase: path.join(symlinkAncestor, "runtime.sqlite"),
      }),
      /symlink ancestor/,
    );
    assert.equal(existsSync(path.join(symlinkTarget, "runtime.sqlite")), false);
    assert.equal(existsSync(path.dirname(input.worktreePath)), false);
  } finally {
    current.cleanup();
  }
});

function runInvalidCli(
  current: PathFixture,
  overrides: Partial<ReturnType<typeof validInput>>,
) {
  const input = { ...validInput(current), ...overrides };
  return {
    input,
    result: spawnSync(
      process.execPath,
      [
        "--no-warnings",
        "--import",
        "tsx",
        CLI_PATH,
        "--repo",
        path.join(current.workspaceRoot, "source-not-reached"),
        "--worktree",
        input.worktreePath,
        "--workspace-root",
        current.workspaceRoot,
        "--control-root",
        current.controlRoot,
        "--kernel-db",
        input.kernelDatabase,
        "--runtime-db",
        input.runtimeDatabase,
        "--artifacts",
        input.artifactDirectory,
        "--scenario",
        "text",
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    ),
  };
}

test("Local Agent CLI validates every path before mkdir or git worktree add", () => {
  const current = fixture();
  try {
    const escapedParent = path.join(current.base, "cli-outside-worktrees");
    const escaped = runInvalidCli(current, {
      worktreePath: path.join(escapedParent, "candidate"),
    });
    assert.notEqual(escaped.result.status, 0);
    assert.match(escaped.result.stderr, /lexical strict descendant/);
    assert.equal(existsSync(escapedParent), false);
    assert.equal(existsSync(path.join(current.controlRoot, "state")), false);
    assert.equal(existsSync(path.join(current.controlRoot, "artifacts")), false);

    const linkedTarget = path.join(current.base, "cli-linked-target");
    const linkedAncestor = path.join(current.workspaceRoot, "cli-linked");
    mkdirSync(linkedTarget);
    symlinkSync(linkedTarget, linkedAncestor, "dir");
    const linked = runInvalidCli(current, {
      worktreePath: path.join(linkedAncestor, "candidate"),
    });
    assert.notEqual(linked.result.status, 0);
    assert.match(linked.result.stderr, /symlink ancestor/);
    assert.equal(existsSync(path.join(linkedTarget, "candidate")), false);
    assert.equal(existsSync(path.join(current.controlRoot, "state")), false);
    assert.equal(existsSync(path.join(current.controlRoot, "artifacts")), false);

    const outsideControl = path.join(current.base, "cli-outside-control");
    const controlled = runInvalidCli(current, {
      runtimeDatabase: path.join(outsideControl, "runtime.sqlite"),
    });
    assert.notEqual(controlled.result.status, 0);
    assert.match(controlled.result.stderr, /strict descendant of control root/);
    assert.equal(existsSync(outsideControl), false);
    assert.equal(
      existsSync(path.join(current.workspaceRoot, "worktrees")),
      false,
    );
    assert.equal(existsSync(path.join(current.controlRoot, "state")), false);
    assert.equal(existsSync(path.join(current.controlRoot, "artifacts")), false);
  } finally {
    current.cleanup();
  }
});
