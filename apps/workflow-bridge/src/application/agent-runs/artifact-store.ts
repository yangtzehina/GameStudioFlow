import {
  closeSync,
  chmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  isSha256Digest,
  sha256Digest,
  type ContentRef,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

function digestHex(digest: Sha256Digest): string {
  if (!isSha256Digest(digest)) {
    throw new Error("artifact digest must be a SHA-256 digest");
  }
  return digest.slice("sha256:".length);
}

function asBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? Buffer.from(content) : content;
}

/**
 * Small local content-addressed store for sealed M1 outputs and diff artifacts.
 *
 * The public URI contains only the digest. Host paths never cross the adapter
 * boundary and therefore remain valid when Kandev uses Docker or SSH.
 */
export class ContentAddressedArtifactStore {
  readonly #directory: string;
  readonly #conversationDirectory: string;

  constructor(directory: string) {
    if (directory.trim() === "") {
      throw new Error("artifact directory must be non-empty");
    }
    this.#directory = path.resolve(directory);
    this.#conversationDirectory = path.join(this.#directory, "conversation");
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    mkdirSync(this.#conversationDirectory, { recursive: true, mode: 0o700 });
    chmodSync(this.#directory, 0o700);
    chmodSync(this.#conversationDirectory, 0o700);
  }

  put(
    kind: string,
    content: string | Uint8Array,
    options: { readonly logicalId?: string; readonly revision?: string | number } = {},
  ): ContentRef {
    if (kind.trim() === "") {
      throw new Error("artifact kind must be non-empty");
    }

    const bytes = asBytes(content);
    const digest = sha256Digest(bytes);
    const hex = digestHex(digest);
    const storageDirectory = this.#directoryForKind(kind);
    const destination = path.join(storageDirectory, `${hex}.blob`);
    const temporary = path.join(
      storageDirectory,
      `.${hex}.${process.pid}.${randomUUID()}.tmp`,
    );

    try {
      const descriptor = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(descriptor, bytes);
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporary, destination);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // The temp file may not have been created.
      }
      const existing = this.#readIfPresent(destination);
      if (existing === null || !Buffer.from(existing).equals(Buffer.from(bytes))) {
        throw error;
      }
    }

    return {
      kind,
      uri: `cas://sha256/${hex}`,
      digest,
      ...(options.logicalId === undefined
        ? {}
        : { logicalId: options.logicalId }),
      ...(options.revision === undefined ? {} : { revision: options.revision }),
    };
  }

  read(digest: Sha256Digest, kind?: string): Uint8Array {
    const hex = digestHex(digest);
    if (kind?.startsWith("conversation/") === true) {
      const namespaced = this.#readIfPresent(
        path.join(this.#conversationDirectory, `${hex}.blob`),
      );
      if (namespaced !== null) return namespaced;
      // Read-only compatibility for snapshots produced before Conversation
      // received its own deletion namespace. GC never deletes this fallback.
    }
    const primary = this.#readIfPresent(
      path.join(this.#directory, `${hex}.blob`),
    );
    if (primary !== null) return primary;
    if (kind === undefined) {
      const conversation = this.#readIfPresent(
        path.join(this.#conversationDirectory, `${hex}.blob`),
      );
      if (conversation !== null) return conversation;
    }
    return readFileSync(path.join(this.#directory, `${hex}.blob`));
  }

  /** Deletes one explicitly addressed CAS object; it never accepts paths. */
  delete(digest: Sha256Digest, kind?: string): boolean {
    const hex = digestHex(digest);
    if (kind === undefined) {
      const primary = path.join(this.#directory, `${hex}.blob`);
      try {
        unlinkSync(primary);
        return true;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
    }
    const directory = kind === undefined
      ? this.#conversationDirectory
      : this.#directoryForKind(kind);
    const destination = path.join(
      directory,
      `${hex}.blob`,
    );
    try {
      unlinkSync(destination);
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        if (kind?.startsWith("conversation/") === true) {
          const legacyPrimary = this.#readIfPresent(
            path.join(this.#directory, `${hex}.blob`),
          );
          if (legacyPrimary !== null) {
            throw new Error(
              "Refusing to delete a legacy/shared Conversation CAS object without reference proof",
            );
          }
        }
        return false;
      }
      throw error;
    }
  }

  #directoryForKind(kind: string | undefined): string {
    return kind?.startsWith("conversation/") === true
      ? this.#conversationDirectory
      : this.#directory;
  }

  #readIfPresent(filename: string): Uint8Array | null {
    try {
      return readFileSync(filename);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return null;
      }
      throw error;
    }
  }
}
