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

test("deletes only an explicitly addressed CAS object", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gameflow-cas-"));
  try {
    const store = new ContentAddressedArtifactStore(directory);
    const kept = store.put("candidate/diff", "keep");
    const removed = store.put("conversation/transcript+json", "remove");

    assert.equal(store.delete(removed.digest), true);
    assert.equal(store.delete(removed.digest), false);
    assert.equal(Buffer.from(store.read(kept.digest)).toString(), "keep");
    assert.throws(
      () => store.delete("sha256:../escape" as typeof removed.digest),
      /SHA-256 digest/,
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("conversation retention cannot delete an identical Candidate blob", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gameflow-cas-kind-"));
  try {
    const store = new ContentAddressedArtifactStore(directory);
    const candidate = store.put("candidate/result", "identical bytes");
    const conversation = store.put(
      "conversation/transcript+json",
      "identical bytes",
    );
    assert.equal(candidate.digest, conversation.digest);
    assert.equal(
      store.delete(conversation.digest, conversation.kind),
      true,
    );
    assert.equal(
      Buffer.from(store.read(candidate.digest, candidate.kind)).toString(),
      "identical bytes",
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("legacy Conversation fallback refuses ambiguous root deletion", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gameflow-cas-legacy-"));
  try {
    const store = new ContentAddressedArtifactStore(directory);
    const legacy = store.put("candidate/result", "legacy shared bytes");

    assert.equal(
      Buffer.from(
        store.read(legacy.digest, "conversation/transcript+json"),
      ).toString(),
      "legacy shared bytes",
    );
    assert.throws(
      () => store.delete(legacy.digest, "conversation/transcript+json"),
      /legacy\/shared Conversation CAS object without reference proof/,
    );
    assert.equal(
      Buffer.from(store.read(legacy.digest, legacy.kind)).toString(),
      "legacy shared bytes",
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
