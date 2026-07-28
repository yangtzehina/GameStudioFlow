import type {
  NegotiateAgentOptions,
} from "@gamestudioflow/kandev-adapter";

export interface KandevReadinessClient {
  connect(): Promise<void>;
  negotiateAgent(
    alias: string,
    options: NegotiateAgentOptions,
  ): Promise<{
    readonly profile: { readonly id: string };
    readonly status: string;
    readonly ready: boolean;
  }>;
}

/**
 * Probe the exact Codex profile selected for M1. Kandev commonly has multiple
 * Codex profiles, so an unscoped negotiation is both ambiguous and unable to
 * prove that readiness applies to the profile the execution will use.
 */
export function createKandevReadinessProbe(
  client: KandevReadinessClient,
  profileId: string,
): () => Promise<{
  readonly ok: boolean;
  readonly agentStatus: string;
}> {
  const selectedProfileId = profileId.trim();
  if (selectedProfileId === "") {
    throw new Error("Kandev readiness requires an agent profile ID");
  }

  return async () => {
    await client.connect();
    const agent = await client.negotiateAgent("codex", {
      profileId: selectedProfileId,
      requireReady: false,
    });
    if (agent.profile.id !== selectedProfileId) {
      throw new Error(
        "Kandev readiness negotiated a different agent profile",
      );
    }
    return {
      ok: agent.ready,
      agentStatus: agent.status,
    };
  };
}
