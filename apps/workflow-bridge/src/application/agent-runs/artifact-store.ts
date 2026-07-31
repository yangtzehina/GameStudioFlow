import {
  closeSync,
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
  sha256Digest,
  type ContentRef,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

function digestHex(digest: Sha256Digest): string {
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

  constructor(directory: string) {
    if (directory.trim() === "") {
      throw new Error("artifact directory must be non-empty");
    }
    this.#directory = path.resolve(directory);
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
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
    const destination = path.join(this.#directory, `${hex}.blob`);
    const temporary = path.join(
      this.#directory,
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

  read(digest: Sha256Digest): Uint8Array {
    return readFileSync(
      path.join(this.#directory, `${digestHex(digest)}.blob`),
    );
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
