import type {
  ConversationAttentionDecisionV1,
  ConversationAttentionInputV1,
  ConversationAttentionPort,
} from "./contracts.js";
import { assertBoundedText } from "./validation.js";

function validateAttentionInput(input: ConversationAttentionInputV1): void {
  for (const [name, value] of Object.entries({
    agentId: input.agentId,
    provider: input.provider,
    channelId: input.channelId,
    threadId: input.threadId,
    actorSubjectId: input.actorSubjectId,
  })) {
    assertBoundedText(value, `attention.${name}`);
  }
}

/**
 * Pure attention policy. Visibility and indexing happen before this decision;
 * only an authorized mention or authorized active-thread continuation wakes a
 * runtime. The Agent's own events are never allowed to wake itself.
 */
export class DefaultConversationAttentionPolicy
  implements ConversationAttentionPort {
  async decide(
    input: ConversationAttentionInputV1,
  ): Promise<ConversationAttentionDecisionV1> {
    validateAttentionInput(input);
    if (!input.authorized) {
      return { action: "ignore", reason: "unauthorized" };
    }
    if (input.actorIsAgent) {
      return { action: "ignore", reason: "self_event" };
    }
    if (input.addressedToAgent) {
      return { action: "wake", reason: "direct_mention" };
    }
    if (input.continuesAgentThread) {
      return { action: "wake", reason: "active_participation" };
    }
    return { action: "index_only", reason: "ambient_message" };
  }
}
