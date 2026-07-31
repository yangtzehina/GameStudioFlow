import {
  accessSync,
  constants as fsConstants,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

import {
  canonicalBridgeControlRoot,
  gitMetadataText,
  IsolatedGitView,
} from "./git-worktree.js";

export interface AgentWorkspaceBoundary {
  readonly root: string;
  readonly controlRoot: string;
  source(candidate: string): string;
  preparedWorktree(candidate: string, expectedBaseCommit: string): string;
}

/**
 * Resolves source and prepared worktree paths against one explicit shared
 * Agent Host root. It rejects the root itself, sibling-prefix tricks,
 * symlink aliases, missing paths, and repositories whose Git top level is not
 * the exact path supplied by the backend.
 */
export class HostAgentWorkspaceBoundary implements AgentWorkspaceBoundary {
  readonly root: string;
  readonly controlRoot: string;

  constructor(root: string, controlRoot: string) {
    if (!path.isAbsolute(root)) {
      throw new Error("M1 Agent workspace root must be an absolute path");
    }
    try {
      this.root = realpathSync.native(root);
      if (!statSync(this.root).isDirectory()) throw new Error("not a directory");
      accessSync(this.root, fsConstants.R_OK | fsConstants.X_OK);
    } catch {
      throw new Error(
        "M1 Agent workspace root must be an existing readable directory",
      );
    }
    this.controlRoot = canonicalBridgeControlRoot(controlRoot, this.root);
  }

  source(candidate: string): string {
    const canonical = this.#canonicalRepository(candidate, "source repository");
    const view = new IsolatedGitView(canonical, this.root, this.controlRoot);
    try {
      if (
        !view.sourceIndexMatchesHead ||
        view.text([
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignore-submodules=all",
          "--no-renames",
        ]) !== ""
      ) {
        throw new Error(
          "M1 source repository must be clean before the Run starts",
        );
      }
    } finally {
      view.close();
    }
    return canonical;
  }

  preparedWorktree(candidate: string, expectedBaseCommit: string): string {
    const canonical = this.#canonicalRepository(candidate, "prepared worktree");
    const view = new IsolatedGitView(canonical, this.root, this.controlRoot);
    try {
      if (view.headCommit !== expectedBaseCommit) {
        throw new Error(
          "M1 prepared worktree HEAD does not match the frozen base commit",
        );
      }
      if (
        !view.sourceIndexMatchesHead ||
        view.text([
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignore-submodules=all",
          "--no-renames",
        ]) !== ""
      ) {
        throw new Error(
          "M1 prepared worktree must be clean before the Agent starts",
        );
      }
    } finally {
      view.close();
    }
    return canonical;
  }

  #canonicalRepository(candidate: string, label: string): string {
    if (!path.isAbsolute(candidate)) {
      throw new Error(`M1 ${label} path must be absolute`);
    }
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
      if (!statSync(canonical).isDirectory()) throw new Error("not a directory");
      accessSync(canonical, fsConstants.R_OK | fsConstants.X_OK);
    } catch {
      throw new Error(`M1 ${label} must exist and be locally readable`);
    }
    if (path.resolve(candidate) !== canonical) {
      throw new Error(`M1 ${label} must not use a symlink alias`);
    }
    const relative = path.relative(this.root, canonical);
    if (
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(
        `M1 ${label} must be a strict descendant of AGENT_WORKSPACE_ROOT`,
      );
    }
    const topLevel = realpathSync.native(
      gitMetadataText(canonical, ["rev-parse", "--show-toplevel"]),
    );
    if (topLevel !== canonical) {
      throw new Error(`M1 ${label} must be the exact Git worktree top level`);
    }
    return canonical;
  }
}
