import type { MattermostNaturalLanguageConfig } from "../config.js";
import { isSafeRepositoryAlias } from "./command-parser.js";

export interface NaturalLanguageRunRoute {
  readonly repoAlias: string;
  readonly instruction: string;
  readonly title: string;
}

export interface NaturalLanguageRunRouter {
  route(
    instruction: string,
    repositoryAliases: readonly string[],
  ): Promise<NaturalLanguageRunRoute>;
}

export class NaturalLanguageRunRoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NaturalLanguageRunRoutingError";
  }
}

function normalizedInstruction(value: string): string {
  if (value.trim() === "") {
    throw new NaturalLanguageRunRoutingError(
      "Natural-language instruction is empty",
    );
  }
  if (value.length > 16_000) {
    throw new NaturalLanguageRunRoutingError(
      "Natural-language instruction exceeds 16000 characters",
    );
  }
  return value;
}

function fallbackTitle(instruction: string): string {
  const firstLine = instruction.trim().split(/\r?\n/, 1)[0] ?? "Agent request";
  return firstLine.length <= 100
    ? firstLine
    : `${firstLine.slice(0, 97)}...`;
}

/**
 * A no-provider fallback remains useful for a one-repository private install.
 * It deterministically selects the sole allowlisted alias while preserving the
 * complete instruction. Authorization remains the caller's responsibility.
 */
export class SingleRepositoryRunRouter implements NaturalLanguageRunRouter {
  async route(
    instruction: string,
    repositoryAliases: readonly string[],
  ): Promise<NaturalLanguageRunRoute> {
    const preserved = normalizedInstruction(instruction);
    if (repositoryAliases.length !== 1 || repositoryAliases[0] === undefined) {
      throw new NaturalLanguageRunRoutingError(
        "Natural-language routing requires a configured parser when more than one repository is allowlisted; use `run <alias> <instruction>`",
      );
    }
    return {
      repoAlias: repositoryAliases[0],
      instruction: preserved,
      title: fallbackTitle(preserved),
    };
  }
}

interface ChatCompletionResponse {
  readonly choices?: readonly [{
    readonly message?: {
      readonly content?: string;
    };
  }];
}

function parseSelection(
  content: string,
  aliases: ReadonlySet<string>,
): { readonly repoAlias: string; readonly title: string } {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new NaturalLanguageRunRoutingError("NLU provider did not return JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new NaturalLanguageRunRoutingError(
      "NLU provider returned an invalid object",
    );
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !["repo_alias", "title"].includes(key)) ||
    typeof record.repo_alias !== "string" ||
    typeof record.title !== "string"
  ) {
    throw new NaturalLanguageRunRoutingError(
      "NLU provider returned an invalid schema",
    );
  }
  const repoAlias = record.repo_alias;
  const title = record.title.trim();
  if (!isSafeRepositoryAlias(repoAlias) || !aliases.has(repoAlias)) {
    throw new NaturalLanguageRunRoutingError(
      "NLU provider selected a repository outside the allowlist",
    );
  }
  if (title === "" || title.length > 120) {
    throw new NaturalLanguageRunRoutingError(
      "NLU provider title must contain 1-120 characters",
    );
  }
  return { repoAlias, title };
}

/**
 * Optional OpenAI-compatible router. Its output can only choose an allowlisted
 * alias and a display title. The original instruction is preserved byte for
 * byte; it cannot expand repository authority or rewrite executable input.
 */
export class OpenAICompatibleRunRouter implements NaturalLanguageRunRouter {
  readonly #config: MattermostNaturalLanguageConfig;
  readonly #fetch: typeof fetch;

  constructor(
    config: MattermostNaturalLanguageConfig,
    fetchImplementation: typeof fetch = fetch,
  ) {
    this.#config = config;
    this.#fetch = fetchImplementation;
  }

  async route(
    instruction: string,
    repositoryAliases: readonly string[],
  ): Promise<NaturalLanguageRunRoute> {
    const preserved = normalizedInstruction(instruction);
    if (
      repositoryAliases.length === 0 ||
      repositoryAliases.some((alias) => !isSafeRepositoryAlias(alias))
    ) {
      throw new NaturalLanguageRunRoutingError("Repository allowlist is invalid");
    }
    const response = await this.#fetch(this.#config.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.#config.apiKey === undefined
          ? {}
          : { authorization: `Bearer ${this.#config.apiKey}` }),
      },
      body: JSON.stringify({
        model: this.#config.model,
        messages: [
          {
            role: "system",
            content: [
              "Route an Agent request to exactly one repository alias.",
              "Do not execute anything and do not rewrite the instruction.",
              `Allowed aliases: ${JSON.stringify(repositoryAliases)}`,
              "Return only the required JSON object.",
            ].join("\n"),
          },
          { role: "user", content: preserved },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "gamestudioflow_run_route",
            strict: true,
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["repo_alias", "title"],
              properties: {
                repo_alias: {
                  type: "string",
                  enum: repositoryAliases,
                },
                title: { type: "string", minLength: 1, maxLength: 120 },
              },
            },
          },
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new NaturalLanguageRunRoutingError(
        `NLU provider returned HTTP ${response.status}`,
      );
    }
    const payload = await response.json() as ChatCompletionResponse;
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new NaturalLanguageRunRoutingError(
        "NLU provider response did not contain message content",
      );
    }
    const selected = parseSelection(content, new Set(repositoryAliases));
    return {
      ...selected,
      instruction: preserved,
    };
  }
}
