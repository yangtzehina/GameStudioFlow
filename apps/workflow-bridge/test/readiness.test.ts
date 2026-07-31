import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  NegotiateAgentOptions,
} from "@gamestudioflow/kandev-adapter";

import { createKandevReadinessProbe } from "../src/integrations/kandev/readiness.ts";

test("readiness selects the configured Codex profile when several exist", async () => {
  const calls: Array<{
    readonly alias: string;
    readonly options: NegotiateAgentOptions;
  }> = [];
  const client = {
    async connect(): Promise<void> {},
    async negotiateAgent(
      alias: string,
      options: NegotiateAgentOptions,
    ) {
      calls.push({ alias, options });
      if (options.profileId === undefined) {
        throw new Error("profile_ambiguous");
      }
      return {
        profile: {
          id: options.profileId,
        },
        status: "ok",
        ready: true,
      };
    },
  };

  const probe = createKandevReadinessProbe(
    client,
    "profile-codex-safe",
  );
  const result = await probe();

  assert.deepEqual(calls, [{
    alias: "codex",
    options: {
      profileId: "profile-codex-safe",
      requireReady: false,
    },
  }]);
  assert.deepEqual(result, {
    ok: true,
    agentStatus: "ok",
  });
});

test("readiness rejects a mismatched profile response", async () => {
  const probe = createKandevReadinessProbe({
    async connect(): Promise<void> {},
    async negotiateAgent() {
      return {
        profile: {
          id: "profile-full-access",
        },
        status: "ok",
        ready: true,
      };
    },
  }, "profile-codex-safe");

  await assert.rejects(
    () => probe(),
    /negotiated a different agent profile/,
  );
});
