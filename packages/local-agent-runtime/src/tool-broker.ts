import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import {
  LocalAgentToolError,
  LocalAgentValidationError,
} from "./errors.js";
import type {
  JsonObject,
  JsonValue,
  ScriptedToolName,
} from "./internal-types.js";
import { canonicalJson, sha256 } from "./store.js";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_MATCHES = 1_000;
const GIT_READ_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LANG: "C",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
} as const;

export interface MutationIntent {
  readonly mutationId: string;
  readonly path: string;
  readonly beforeDigest: string;
  readonly afterDigest: string;
}

export interface MutationLedger {
  recordIntent(intent: MutationIntent): void;
  recordApplied(intent: MutationIntent): void;
  afterIntent?(intent: MutationIntent): void | Promise<void>;
}

interface FileIdentity {
  readonly device: number;
  readonly inode: number;
  readonly size: number;
}

function requiredString(
  input: JsonObject,
  key: string,
  options: { readonly allowEmpty?: boolean } = {},
): string {
  const value = input[key];
  if (
    typeof value !== "string" ||
    (!options.allowEmpty && value.length === 0)
  ) {
    throw new LocalAgentToolError(
      `Tool argument ${key} must be ${options.allowEmpty ? "a string" : "a non-empty string"}.`,
    );
  }
  return value;
}

function assertOnlyKeys(input: JsonObject, allowed: readonly string[]): void {
  const extras = Object.keys(input).filter((key) => !allowed.includes(key));
  if (extras.length > 0) {
    throw new LocalAgentToolError(
      `Unexpected tool argument(s): ${extras.sort().join(", ")}.`,
    );
  }
}

export class TrackedFileToolBroker {
  readonly #root: string;
  readonly #tracked: ReadonlySet<string>;
  readonly #ledger: MutationLedger;

  constructor(
    worktreePath: string,
    baseCommit: string,
    ledger: MutationLedger,
  ) {
    if (!path.isAbsolute(worktreePath)) {
      throw new LocalAgentValidationError("Worktree path must be absolute.");
    }
    const rootStat = lstatSync(worktreePath);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new LocalAgentValidationError(
        "Worktree path must be a real directory, not a symlink.",
      );
    }
    this.#root = realpathSync(worktreePath);
    const gitRoot = execFileSync(
      "git",
      ["-C", this.#root, "rev-parse", "--show-toplevel"],
      { encoding: "utf8", env: GIT_READ_ENV },
    ).trim();
    if (realpathSync(gitRoot) !== this.#root) {
      throw new LocalAgentValidationError(
        "Worktree path must be the Git worktree root.",
      );
    }
    const resolvedCommit = execFileSync(
      "git",
      ["-C", this.#root, "rev-parse", "--verify", `${baseCommit}^{commit}`],
      { encoding: "utf8", env: GIT_READ_ENV },
    ).trim();
    if (resolvedCommit !== baseCommit) {
      throw new LocalAgentValidationError(
        "baseCommit must be the full object id of an existing commit.",
      );
    }
    const output = execFileSync(
      "git",
      ["-C", this.#root, "ls-tree", "-r", "-z", "--name-only", baseCommit],
      {
        encoding: "buffer",
        maxBuffer: 16 * 1024 * 1024,
        env: GIT_READ_ENV,
      },
    );
    this.#tracked = new Set(
      output
        .toString("utf8")
        .split("\0")
        .filter((entry) => entry.length > 0),
    );
    this.#ledger = ledger;
  }

  async execute(name: ScriptedToolName, input: JsonObject): Promise<string> {
    switch (name) {
      case "list_tracked_files": {
        assertOnlyKeys(input, []);
        return canonicalJson([...this.#tracked].sort() as JsonValue);
      }
      case "read_tracked_file": {
        assertOnlyKeys(input, ["path"]);
        return this.#readText(requiredString(input, "path")).text;
      }
      case "search_tracked_text": {
        assertOnlyKeys(input, ["path", "query"]);
        const relativePath = requiredString(input, "path");
        const query = requiredString(input, "query");
        const { text } = this.#readText(relativePath);
        const matches: { line: number; column: number; text: string }[] = [];
        const lines = text.split("\n");
        for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
          const line = lines[lineIndex] ?? "";
          let from = 0;
          while (matches.length < MAX_SEARCH_MATCHES) {
            const column = line.indexOf(query, from);
            if (column < 0) break;
            matches.push({ line: lineIndex + 1, column: column + 1, text: line });
            from = column + Math.max(1, query.length);
          }
          if (matches.length === MAX_SEARCH_MATCHES) break;
        }
        return canonicalJson({ matches } as JsonValue);
      }
      case "replace_exact_text": {
        assertOnlyKeys(input, ["path", "oldText", "newText"]);
        const relativePath = requiredString(input, "path");
        const oldText = requiredString(input, "oldText");
        const newText = requiredString(input, "newText", { allowEmpty: true });
        return this.#replaceExact(relativePath, oldText, newText);
      }
    }
  }

  #safeFile(relativePath: string): string {
    if (
      relativePath !== relativePath.normalize("NFC") ||
      path.isAbsolute(relativePath) ||
      path.win32.isAbsolute(relativePath) ||
      relativePath.includes("\\") ||
      relativePath.includes("\0")
    ) {
      throw new LocalAgentToolError("Tool path must be a normalized relative POSIX path.");
    }
    const segments = relativePath.split("/");
    if (
      segments.some(
        (segment) =>
          segment.length === 0 ||
          segment === "." ||
          segment === ".." ||
          segment.toLowerCase() === ".git",
      )
    ) {
      throw new LocalAgentToolError(
        "Tool path cannot contain empty, dot, parent, or .git segments.",
      );
    }
    if (!this.#tracked.has(relativePath)) {
      throw new LocalAgentToolError(
        `Tool path is not tracked at the pinned base commit: ${relativePath}`,
      );
    }
    let current = this.#root;
    for (const segment of segments) {
      current = path.join(current, segment);
      let stat;
      try {
        stat = lstatSync(current);
      } catch (error) {
        throw new LocalAgentToolError(
          `Tracked path is missing: ${relativePath}`,
          { cause: error },
        );
      }
      if (stat.isSymbolicLink()) {
        throw new LocalAgentToolError(
          `Symlinks are forbidden by the tracked-file broker: ${relativePath}`,
        );
      }
    }
    const resolved = path.resolve(this.#root, relativePath);
    if (!resolved.startsWith(`${this.#root}${path.sep}`)) {
      throw new LocalAgentToolError("Tool path escaped the worktree.");
    }
    const finalStat = lstatSync(resolved);
    if (!finalStat.isFile()) {
      throw new LocalAgentToolError(`Tool path is not a regular file: ${relativePath}`);
    }
    if (finalStat.size > MAX_FILE_BYTES) {
      throw new LocalAgentToolError(
        `Tracked file exceeds the ${MAX_FILE_BYTES}-byte tool limit.`,
      );
    }
    return resolved;
  }

  #readText(relativePath: string): {
    readonly text: string;
    readonly bytes: Buffer;
    readonly identity: FileIdentity;
  } {
    const filename = this.#safeFile(relativePath);
    const noFollow = constants.O_NOFOLLOW ?? 0;
    const descriptor = openSync(filename, constants.O_RDONLY | noFollow);
    let bytes: Buffer;
    let identity: FileIdentity;
    try {
      const before = fstatSync(descriptor);
      if (!before.isFile()) {
        throw new LocalAgentToolError(
          `Tool path is not a regular file: ${relativePath}`,
        );
      }
      if (before.size > MAX_FILE_BYTES) {
        throw new LocalAgentToolError(
          `Tracked file exceeds the ${MAX_FILE_BYTES}-byte tool limit.`,
        );
      }
      bytes = readFileSync(descriptor);
      const after = fstatSync(descriptor);
      if (
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.size !== before.size ||
        bytes.length !== before.size
      ) {
        throw new LocalAgentToolError(
          `Tracked file changed while it was being read: ${relativePath}`,
        );
      }
      identity = {
        device: before.dev,
        inode: before.ino,
        size: before.size,
      };
    } finally {
      closeSync(descriptor);
    }
    if (bytes.includes(0)) {
      throw new LocalAgentToolError(`Binary files are forbidden: ${relativePath}`);
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      throw new LocalAgentToolError(
        `Tracked file is not valid UTF-8: ${relativePath}`,
        { cause: error },
      );
    }
    return { text, bytes, identity };
  }

  async #replaceExact(
    relativePath: string,
    oldText: string,
    newText: string,
  ): Promise<string> {
    const { text, bytes, identity } = this.#readText(relativePath);
    const first = text.indexOf(oldText);
    const second = first < 0 ? -1 : text.indexOf(oldText, first + oldText.length);
    if (first < 0) {
      throw new LocalAgentToolError("replace_exact_text oldText was not found.");
    }
    if (second >= 0) {
      throw new LocalAgentToolError(
        "replace_exact_text oldText must match exactly once.",
      );
    }
    const next = `${text.slice(0, first)}${newText}${text.slice(first + oldText.length)}`;
    const nextBytes = Buffer.from(next, "utf8");
    if (nextBytes.length > MAX_FILE_BYTES) {
      throw new LocalAgentToolError("Replacement would exceed the file-size limit.");
    }
    const intent: MutationIntent = {
      mutationId: `mutation_${randomUUID()}`,
      path: relativePath,
      beforeDigest: sha256(bytes),
      afterDigest: sha256(nextBytes),
    };
    this.#ledger.recordIntent(intent);
    await this.#ledger.afterIntent?.(intent);

    const filename = this.#safeFile(relativePath);
    const noFollow = constants.O_NOFOLLOW ?? 0;
    const descriptor = openSync(filename, constants.O_RDWR | noFollow);
    try {
      const beforeVerification = fstatSync(descriptor);
      const currentBytes = readFileSync(descriptor);
      const afterVerification = fstatSync(descriptor);
      const currentDigest = sha256(currentBytes);
      if (
        !beforeVerification.isFile() ||
        beforeVerification.dev !== identity.device ||
        beforeVerification.ino !== identity.inode ||
        beforeVerification.size !== identity.size ||
        afterVerification.dev !== beforeVerification.dev ||
        afterVerification.ino !== beforeVerification.ino ||
        afterVerification.size !== beforeVerification.size ||
        currentBytes.length !== identity.size ||
        currentDigest !== intent.beforeDigest
      ) {
        throw new LocalAgentToolError(
          `Tracked file changed after the mutation intent was recorded: ${relativePath}`,
        );
      }

      let written = 0;
      while (written < nextBytes.length) {
        const count = writeSync(
          descriptor,
          nextBytes,
          written,
          nextBytes.length - written,
          written,
        );
        if (count === 0) {
          throw new LocalAgentToolError(
            `Replacement write made no progress: ${relativePath}`,
          );
        }
        written += count;
      }
      ftruncateSync(descriptor, nextBytes.length);
    } finally {
      closeSync(descriptor);
    }
    this.#ledger.recordApplied(intent);
    return canonicalJson({
      mutationId: intent.mutationId,
      path: relativePath,
      beforeDigest: intent.beforeDigest,
      afterDigest: intent.afterDigest,
    });
  }
}
