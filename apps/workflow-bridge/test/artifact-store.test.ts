import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { sha256Digest } from "@gamestudioflow/protocol";

import { ContentAddressedArtifactStore } from "../src/application/agent-runs/artifact-store.ts";

test("stores immutable bytes behind a path-free content address", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gameflow-cas-"));
  try {
    const store = new ContentAddressedArtifactStore(directory);
    const ref = store.put("candidate/diff", "same bytes", {
      logicalId: "run-1-diff",
      revision: 1,
    });

    assert.equal(ref.digest, sha256Digest("same bytes"));
    assert.equal(
      ref.uri,
      `cas://sha256/${ref.digest.slice("sha256:".length)}`,
    );
    assert.equal(ref.uri.includes(directory), false);
    assert.equal(Buffer.from(store.read(ref.digest)).toString(), "same bytes");

    const replay = store.put("candidate/diff", "same bytes");
    assert.equal(replay.digest, ref.digest);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("rejects empty store and artifact names", () => {
  assert.throws(
    () => new ContentAddressedArtifactStore(" "),
    /directory must be non-empty/,
  );

  const directory = mkdtempSync(path.join(tmpdir(), "gameflow-cas-"));
  try {
    const store = new ContentAddressedArtifactStore(directory);
    assert.throws(() => store.put("", "bytes"), /kind must be non-empty/);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
