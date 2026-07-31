import { sha256Digest } from "@gamestudioflow/protocol";
import type { Sha256Digest } from "@gamestudioflow/protocol";

import type {
  CancelTurnInput,
  CancelTurnRequest,
  PrepareExecutionInput,
  PrepareExecutionRequest,
  RuntimeAttestation,
  RuntimeChangeFingerprintInput,
  RuntimeMutationLedgerEntry,
  StartExecutionInput,
  StartExecutionRequest,
  StopExecutionInput,
  StopExecutionRequest,
} from "./types.js";

export function runtimeAttestationDigest(
  attestation: RuntimeAttestation,
): Sha256Digest {
  const { issuedAt: _issuedAt, ...stableAttestation } = attestation;
  return sha256Digest(stableAttestation);
}

export function prepareExecutionRequestDigest(
  request: PrepareExecutionRequest,
): Sha256Digest {
  return sha256Digest(request);
}

export function startExecutionRequestDigest(
  request: StartExecutionRequest,
): Sha256Digest {
  return sha256Digest(request);
}

export function cancelTurnRequestDigest(
  request: CancelTurnRequest,
): Sha256Digest {
  return sha256Digest(request);
}

export function stopExecutionRequestDigest(
  request: StopExecutionRequest,
): Sha256Digest {
  return sha256Digest(request);
}

export function createPrepareExecutionInput(
  request: PrepareExecutionRequest,
): PrepareExecutionInput {
  return {
    ...request,
    requestDigest: prepareExecutionRequestDigest(request),
  };
}

export function createStartExecutionInput(
  request: StartExecutionRequest,
): StartExecutionInput {
  return { ...request, requestDigest: startExecutionRequestDigest(request) };
}

export function createCancelTurnInput(
  request: CancelTurnRequest,
): CancelTurnInput {
  return { ...request, requestDigest: cancelTurnRequestDigest(request) };
}

export function createStopExecutionInput(
  request: StopExecutionRequest,
): StopExecutionInput {
  return { ...request, requestDigest: stopExecutionRequestDigest(request) };
}

export function runtimeMutationLedgerDigest(
  entries: readonly RuntimeMutationLedgerEntry[],
): Sha256Digest {
  return sha256Digest(entries);
}

export function runtimeChangeFingerprint(
  snapshot: RuntimeChangeFingerprintInput,
): Sha256Digest {
  return sha256Digest({
    baseCommit: snapshot.baseCommit,
    complete: snapshot.complete,
    executionId: snapshot.executionId,
    files: snapshot.files,
    headCommit: snapshot.headCommit,
    ledger: snapshot.ledger,
    sessionId: snapshot.sessionId,
    truncated: snapshot.truncated,
    turnId: snapshot.turnId,
  });
}
