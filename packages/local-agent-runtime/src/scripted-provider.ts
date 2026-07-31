import { LocalAgentValidationError } from "./errors.js";
import type {
  ScriptedProviderStep,
  ScriptedScenario,
} from "./internal-types.js";

function validateStep(step: ScriptedProviderStep, index: number): void {
  if (step.kind === "delay") {
    if (!Number.isSafeInteger(step.ms) || step.ms < 0 || step.ms > 60_000) {
      throw new LocalAgentValidationError(
        `Scripted delay at index ${index} must be between 0 and 60000ms.`,
      );
    }
    return;
  }
  if (step.kind === "text") {
    if (typeof step.text !== "string") {
      throw new LocalAgentValidationError(
        `Scripted text at index ${index} must be a string.`,
      );
    }
    return;
  }
  if (step.kind === "error") {
    if (step.message.trim().length === 0) {
      throw new LocalAgentValidationError(
        `Scripted error at index ${index} must have a message.`,
      );
    }
    return;
  }
  if (step.kind === "tool") {
    if (step.callId !== undefined && step.callId.trim().length === 0) {
      throw new LocalAgentValidationError(
        `Scripted tool call at index ${index} has an empty call id.`,
      );
    }
    return;
  }
  const neverStep: never = step;
  throw new LocalAgentValidationError(
    `Unsupported scripted step: ${JSON.stringify(neverStep)}`,
  );
}

export class ScriptedProvider {
  readonly #scenarios = new Map<string, ScriptedScenario>();

  constructor(
    scenarios:
      | readonly ScriptedScenario[]
      | Readonly<Record<string, readonly ScriptedProviderStep[]>>,
  ) {
    const normalized: readonly ScriptedScenario[] = Array.isArray(scenarios)
      ? (scenarios as readonly ScriptedScenario[])
      : Object.entries(scenarios).map(([id, steps]) => ({ id, steps }));
    for (const scenario of normalized) {
      if (scenario.id.trim().length === 0) {
        throw new LocalAgentValidationError("Scenario id must be non-empty.");
      }
      if (this.#scenarios.has(scenario.id)) {
        throw new LocalAgentValidationError(
          `Duplicate scripted scenario: ${scenario.id}`,
        );
      }
      if (scenario.steps.length > 64) {
        throw new LocalAgentValidationError(
          `Scripted scenario ${scenario.id} exceeds the 64-cycle limit.`,
        );
      }
      if (scenario.steps.filter((step) => step.kind === "tool").length > 32) {
        throw new LocalAgentValidationError(
          `Scripted scenario ${scenario.id} exceeds the 32-tool-call limit.`,
        );
      }
      const textBytes = scenario.steps.reduce(
        (total, step) =>
          total +
          (step.kind === "text" ? Buffer.byteLength(step.text, "utf8") : 0),
        0,
      );
      if (textBytes > 1024 * 1024) {
        throw new LocalAgentValidationError(
          `Scripted scenario ${scenario.id} exceeds the 1MiB text limit.`,
        );
      }
      scenario.steps.forEach(validateStep);
      this.#scenarios.set(scenario.id, {
        id: scenario.id,
        steps: structuredClone(scenario.steps),
      });
    }
  }

  scenario(id: string): ScriptedScenario {
    const scenario = this.#scenarios.get(id);
    if (scenario === undefined) {
      throw new LocalAgentValidationError(`Unknown scripted scenario: ${id}`);
    }
    return structuredClone(scenario);
  }
}
