import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import type { RunExecution } from "@gamestudioflow/context-kernel";
import { sha256Digest } from "@gamestudioflow/protocol";

const FULL_GIT_OBJECT_ID = /^[0-9a-f]{40}$/;
const EMPTY_TREE_OBJECT_ID =
  "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_INDEX_BYTES = 64 * 1024 * 1024;

function inside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function gitEnvironment(
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  return {
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C",
    LC_ALL: "C",
    PAGER: "cat",
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    ...extra,
  };
}

function overlaps(left: string, right: string): boolean {
  return (
    left === right ||
    inside(left, right) ||
    inside(right, left)
  );
}

/**
 * Resolves the private directory used for Bridge-owned Git metadata.
 *
 * M1 permits the Agent to write only AGENT_WORKSPACE_ROOT and its sandbox
 * scratch directory. The control root must be an exact, owner-controlled path
 * outside both locations. In the supported deployment it lives in the
 * workflow-bridge container's private data volume and is not mounted into the
 * native Kandev/Agent namespace.
 */
export function canonicalBridgeControlRoot(
  configuredControlRoot: string,
  workspaceRoot: string,
): string {
  if (!path.isAbsolute(configuredControlRoot)) {
    throw new Error("BRIDGE_CONTROL_ROOT must be an absolute path");
  }

  let canonicalControlRoot: string;
  let canonicalWorkspaceRoot: string;
  let metadata: ReturnType<typeof statSync>;
  try {
    canonicalControlRoot = realpathSync.native(configuredControlRoot);
    canonicalWorkspaceRoot = realpathSync.native(workspaceRoot);
    metadata = statSync(canonicalControlRoot);
    if (!metadata.isDirectory()) throw new Error("not a directory");
    accessSync(
      canonicalControlRoot,
      fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK,
    );
  } catch {
    throw new Error(
      "BRIDGE_CONTROL_ROOT must reference an existing readable and writable directory",
    );
  }

  if (path.resolve(configuredControlRoot) !== canonicalControlRoot) {
    throw new Error("BRIDGE_CONTROL_ROOT must not use a symlink alias");
  }
  if (overlaps(canonicalControlRoot, canonicalWorkspaceRoot)) {
    throw new Error(
      "BRIDGE_CONTROL_ROOT must not overlap AGENT_WORKSPACE_ROOT",
    );
  }

  const temporaryDirectory = realpathSync.native(os.tmpdir());
  if (overlaps(canonicalControlRoot, temporaryDirectory)) {
    throw new Error(
      "BRIDGE_CONTROL_ROOT must not overlap the host temporary directory",
    );
  }

  const currentUserId = process.getuid?.();
  if (
    (currentUserId !== undefined && metadata.uid !== currentUserId) ||
    (metadata.mode & 0o022) !== 0
  ) {
    throw new Error(
      "BRIDGE_CONTROL_ROOT must be owned by the Bridge user and not group/world writable",
    );
  }

  return canonicalControlRoot;
}

/**
 * Runs Git metadata queries that do not inspect worktree file content.
 *
 * Global and system configuration are excluded. Repository configuration may
 * still be parsed by Git, so this helper must never be used for commands such
 * as status or diff that can invoke configured filters, fsmonitor, textconv,
 * or external diff helpers.
 */
export function gitMetadataText(
  repositoryPath: string,
  args:
    | readonly ["branch", "--show-current"]
    | readonly ["rev-parse", "HEAD"]
    | readonly ["rev-parse", "--show-toplevel"]
    | readonly [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir" | "--git-dir",
    ],
): string {
  let safeDirectory: string;
  try {
    safeDirectory = realpathSync.native(repositoryPath);
  } catch {
    throw new Error(
      "M1 Agent Host path must be a locally readable Git worktree",
    );
  }
  try {
    return execFileSync(
      "git",
      [
        "--no-pager",
        "-c",
        `safe.directory=${safeDirectory}`,
        "-C",
        safeDirectory,
        ...args,
      ],
      {
        encoding: "utf8",
        env: gitEnvironment(),
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
  } catch {
    throw new Error(
      "M1 Agent Host path must be a locally readable Git worktree",
    );
  }
}

function canonicalContainedPath(
  candidate: string,
  workspaceRoot: string,
  label: string,
): string {
  let canonical: string;
  try {
    canonical = realpathSync.native(candidate);
    if (!inside(canonical, workspaceRoot)) throw new Error("outside root");
  } catch {
    throw new Error(
      `M1 Git ${label} must be inside AGENT_WORKSPACE_ROOT`,
    );
  }
  return canonical;
}

/**
 * A disposable Git metadata directory for read-only host inspection.
 *
 * The real index is copied into the private control root for conflict and
 * staged-tree checks. A separate trusted content index is rebuilt from the
 * current HEAD and the object store is mounted as a read-only alternate;
 * repository-local Git configuration and attributes are not reused. This
 * prevents an Agent-controlled fsmonitor, clean filter, textconv, or external
 * diff setting from executing on the Workflow Bridge host while status and
 * patch bytes are collected. Staged but uncommitted new files therefore
 * remain unsupported in M1 and fail as untracked; a committed new file is
 * part of HEAD and remains representable.
 */
export class IsolatedGitView {
  readonly #temporaryGitDirectory: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly headCommit: string;
  readonly sourceIndexDigest: string;
  readonly sourceIndexMatchesHead: boolean;

  constructor(
    worktreePath: string,
    workspaceRoot: string,
    bridgeControlRoot: string,
  ) {
    const canonicalRoot = realpathSync.native(workspaceRoot);
    const canonicalWorktree = realpathSync.native(worktreePath);
    if (!inside(canonicalWorktree, canonicalRoot)) {
      throw new Error(
        "M1 Git worktree must be inside AGENT_WORKSPACE_ROOT",
      );
    }

    const headCommit = gitMetadataText(canonicalWorktree, [
      "rev-parse",
      "HEAD",
    ]);
    if (!FULL_GIT_OBJECT_ID.test(headCommit)) {
      throw new Error("M1 local worktree HEAD is not a full Git object ID");
    }

    const gitDirectory = canonicalContainedPath(
      gitMetadataText(canonicalWorktree, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]),
      canonicalRoot,
      "directory",
    );
    const commonDirectory = canonicalContainedPath(
      gitMetadataText(canonicalWorktree, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]),
      canonicalRoot,
      "common directory",
    );
    const objectDirectory = canonicalContainedPath(
      path.join(commonDirectory, "objects"),
      canonicalRoot,
      "object directory",
    );
    if (
      !statSync(gitDirectory).isDirectory() ||
      !statSync(commonDirectory).isDirectory() ||
      !statSync(objectDirectory).isDirectory()
    ) {
      throw new Error("M1 Git metadata layout is invalid");
    }
    if (
      objectDirectory.includes(path.delimiter) ||
      objectDirectory.includes("\n")
    ) {
      throw new Error("M1 Git object directory path is not representable");
    }
    for (const alternatesName of ["alternates", "http-alternates"]) {
      const alternatesPath = path.join(
        objectDirectory,
        "info",
        alternatesName,
      );
      if (!existsSync(alternatesPath)) continue;
      const alternates = lstatSync(alternatesPath);
      if (
        alternates.isSymbolicLink() ||
        !alternates.isFile() ||
        alternates.size !== 0
      ) {
        throw new Error("M1 Git object alternates are not supported");
      }
    }

    const canonicalControlRoot = canonicalBridgeControlRoot(
      bridgeControlRoot,
      canonicalRoot,
    );
    const temporaryGitDirectory = realpathSync.native(
      mkdtempSync(
        path.join(canonicalControlRoot, ".git-view-"),
      ),
    );
    const temporaryObjectDirectory = path.join(
      temporaryGitDirectory,
      "objects",
    );
    const trustedSourceIndex = path.join(
      temporaryGitDirectory,
      "source.index",
    );
    let sourceIndexDigest: string;
    try {
      mkdirSync(temporaryObjectDirectory);
      mkdirSync(path.join(temporaryGitDirectory, "refs"));
      writeFileSync(
        path.join(temporaryGitDirectory, "HEAD"),
        `${headCommit}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      writeFileSync(
        path.join(temporaryGitDirectory, "config"),
        [
          "[core]",
          "\trepositoryformatversion = 0",
          "\tbare = false",
          "\tfilemode = true",
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o600 },
      );
      const sourceIndex = path.join(gitDirectory, "index");
      const sourceIndexMetadata = lstatSync(sourceIndex);
      if (
        sourceIndexMetadata.isSymbolicLink() ||
        !sourceIndexMetadata.isFile() ||
        sourceIndexMetadata.size > MAX_INDEX_BYTES
      ) {
        throw new Error("M1 Git index layout is invalid");
      }
      const sourceIndexDescriptor = openSync(
        sourceIndex,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
      );
      let sourceIndexBytes: Buffer;
      try {
        const openedMetadata = fstatSync(sourceIndexDescriptor);
        if (
          !openedMetadata.isFile() ||
          openedMetadata.dev !== sourceIndexMetadata.dev ||
          openedMetadata.ino !== sourceIndexMetadata.ino ||
          openedMetadata.size !== sourceIndexMetadata.size ||
          openedMetadata.size > MAX_INDEX_BYTES
        ) {
          throw new Error("M1 Git index changed while it was opened");
        }
        sourceIndexBytes = readFileSync(sourceIndexDescriptor);
        const completedMetadata = fstatSync(sourceIndexDescriptor);
        if (
          completedMetadata.dev !== openedMetadata.dev ||
          completedMetadata.ino !== openedMetadata.ino ||
          completedMetadata.size !== openedMetadata.size ||
          completedMetadata.mtimeMs !== openedMetadata.mtimeMs ||
          completedMetadata.ctimeMs !== openedMetadata.ctimeMs ||
          sourceIndexBytes.byteLength !== openedMetadata.size
        ) {
          throw new Error("M1 Git index changed while it was read");
        }
      } finally {
        closeSync(sourceIndexDescriptor);
      }
      writeFileSync(trustedSourceIndex, sourceIndexBytes, {
        flag: "wx",
        mode: 0o600,
      });
      sourceIndexDigest = `sha256:${createHash("sha256")
        .update(sourceIndexBytes)
        .digest("hex")}`;
    } catch (error) {
      rmSync(temporaryGitDirectory, { force: true, recursive: true });
      throw error;
    }

    this.#temporaryGitDirectory = temporaryGitDirectory;
    this.headCommit = headCommit;
    this.sourceIndexDigest = sourceIndexDigest;
    this.#environment = gitEnvironment({
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objectDirectory,
      GIT_ATTR_SOURCE: EMPTY_TREE_OBJECT_ID,
      GIT_DIR: temporaryGitDirectory,
      GIT_INDEX_FILE: path.join(temporaryGitDirectory, "index"),
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_OBJECT_DIRECTORY: temporaryObjectDirectory,
      GIT_WORK_TREE: canonicalWorktree,
    });
    try {
      const sourceIndexEnvironment = {
        ...this.#environment,
        GIT_INDEX_FILE: trustedSourceIndex,
      };
      const unmergedEntries = execFileSync(
        "git",
        ["ls-files", "--unmerged", "-z"],
        {
          encoding: null,
          env: sourceIndexEnvironment,
          maxBuffer: MAX_INDEX_BYTES,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      if (unmergedEntries.byteLength !== 0) {
        throw new Error(
          "M1 candidate contains an unresolved Git index conflict",
        );
      }
      const sourceIndexEntries = execFileSync(
        "git",
        ["ls-files", "--stage", "-z"],
        {
          encoding: "utf8",
          env: sourceIndexEnvironment,
          maxBuffer: MAX_INDEX_BYTES,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      if (
        sourceIndexEntries
          .split("\0")
          .some((entry) => entry.startsWith("160000 "))
      ) {
        throw new Error("M1 Git submodules are not supported");
      }
      const sourceIndexTree = execFileSync(
        "git",
        ["write-tree"],
        {
          encoding: "utf8",
          env: sourceIndexEnvironment,
          maxBuffer: MAX_INDEX_BYTES,
          stdio: ["ignore", "pipe", "pipe"],
        },
      ).trim();
      const headTree = execFileSync(
        "git",
        ["rev-parse", `${headCommit}^{tree}`],
        {
          encoding: "utf8",
          env: this.#environment,
          maxBuffer: MAX_INDEX_BYTES,
          stdio: ["ignore", "pipe", "pipe"],
        },
      ).trim();
      this.sourceIndexMatchesHead = sourceIndexTree === headTree;
      execFileSync("git", ["read-tree", headCommit], {
        encoding: "utf8",
        env: this.#environment,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const indexEntries = execFileSync(
        "git",
        ["ls-files", "--stage", "-z"],
        {
          encoding: "utf8",
          env: this.#environment,
          maxBuffer: 64 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      if (
        indexEntries
          .split("\0")
          .some((entry) => entry.startsWith("160000 "))
      ) {
        throw new Error("M1 Git submodules are not supported");
      }
      const emptyTree = execFileSync(
        "git",
        ["hash-object", "-w", "-t", "tree", "--stdin"],
        {
          encoding: "utf8",
          env: this.#environment,
          input: Buffer.alloc(0),
          stdio: ["pipe", "pipe", "pipe"],
        },
      ).trim();
      if (emptyTree !== EMPTY_TREE_OBJECT_ID) {
        throw new Error("unexpected empty tree object ID");
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  bytes(args: readonly string[]): Uint8Array {
    try {
      return execFileSync("git", [
        "--no-pager",
        "--no-replace-objects",
        "--no-optional-locks",
        `--attr-source=${EMPTY_TREE_OBJECT_ID}`,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ], {
        encoding: null,
        env: this.#environment,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      throw new Error(
        "M1 could not inspect the local worktree with isolated Git metadata",
      );
    }
  }

  text(args: readonly string[]): string {
    return Buffer.from(this.bytes(args)).toString("utf8").trim();
  }

  close(): void {
    rmSync(this.#temporaryGitDirectory, {
      force: true,
      recursive: true,
    });
  }

}

export interface LocalWorktreeSnapshot {
  readonly path: string;
  readonly headCommit: string;
  readonly statusBytes: Uint8Array;
  readonly patchBytes: Uint8Array;
  readonly fingerprint: string;
}

export interface AgentWorktreeInspector {
  snapshot(execution: RunExecution): LocalWorktreeSnapshot;
}

export class HostGitWorktreeInspector implements AgentWorktreeInspector {
  readonly #workspaceRoot: string;
  readonly #controlRoot: string;

  constructor(workspaceRoot: string, controlRoot: string) {
    this.#workspaceRoot = workspaceRoot;
    this.#controlRoot = controlRoot;
  }

  snapshot(execution: RunExecution): LocalWorktreeSnapshot {
    return localWorktreeSnapshot(
      execution,
      this.#workspaceRoot,
      this.#controlRoot,
    );
  }
}

function localWorktreeSnapshot(
  execution: RunExecution,
  workspaceRoot: string,
  controlRoot: string,
): LocalWorktreeSnapshot {
  const configuredPath = execution.worktrees[0]?.path;
  if (configuredPath === undefined || configuredPath.trim().length === 0) {
    throw new Error("M1 execution is missing its local worktree path");
  }
  let worktreePath: string;
  try {
    worktreePath = realpathSync.native(configuredPath);
  } catch {
    throw new Error(
      "M1 requires the Kandev worktree to be readable on the Workflow Bridge host",
    );
  }
  const view = new IsolatedGitView(worktreePath, workspaceRoot, controlRoot);
  try {
    const statusBytes = view.bytes([
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=all",
      "--no-renames",
    ]);
    const statusRecords = Buffer.from(statusBytes)
      .toString("utf8")
      .split("\0")
      .filter((record) => record.length > 0);
    for (const record of statusRecords) {
      if (record.slice(0, 2) === "??") {
        throw new Error(
          "M1 candidate contains an untracked file omitted by the raw-byte host patch; commit it or modify only tracked files",
        );
      }
    }
    const headCommit = view.headCommit;
    const baseCommit = execution.metadata?.expected_base_commit;
    if (typeof baseCommit !== "string" || baseCommit.length === 0) {
      throw new Error(
        "Run execution is missing immutable expected_base_commit metadata",
      );
    }
    const patchBytes = view.bytes([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--binary",
      "--full-index",
      "--ignore-submodules=all",
      "--no-renames",
      baseCommit,
      "--",
    ]);
    return {
      path: worktreePath,
      headCommit,
      statusBytes,
      patchBytes,
      fingerprint: sha256Digest({
        head_commit: headCommit,
        source_index_digest: view.sourceIndexDigest,
        status_digest: sha256Digest(statusBytes),
        patch_digest: sha256Digest(patchBytes),
      }),
    };
  } finally {
    view.close();
  }
}
