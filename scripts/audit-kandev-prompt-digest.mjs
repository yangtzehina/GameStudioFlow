import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const EXPECTED_COMMIT = "5b2cd5954566fddf3ae1136f9a8ec2d12bc81324";
const EXPECTED_DIGEST =
  "sha256:c7ccf2e3f56ff169842a06f2f65701ac28a7811242fb72d0601252af1df40485";
const sourceRoot = process.argv[2];

if (sourceRoot === undefined) {
  throw new Error(
    "usage: node scripts/audit-kandev-prompt-digest.mjs <kandev-source-root>",
  );
}

const commit = execFileSync("git", ["-C", sourceRoot, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
if (commit !== EXPECTED_COMMIT) {
  throw new Error(`expected Kandev ${EXPECTED_COMMIT}, observed ${commit}`);
}

const prompt = readFileSync(
  path.join(
    sourceRoot,
    "apps/backend/config/prompts/kandev-context.md",
  ),
  "utf8",
).trim();
const source = readFileSync(
  path.join(
    sourceRoot,
    "apps/backend/internal/sysprompt/sysprompt.go",
  ),
  "utf8",
);
const expression = source.match(
  /const coordinatorTaskControlSection = ([\s\S]*?)\n\n\/\/ KandevContextOptions/,
)?.[1];
if (expression === undefined) {
  throw new Error("could not locate coordinatorTaskControlSection");
}
const coordinatorControls = [...expression.matchAll(/"(?:\\.|[^"\\])*"/g)]
  .map(([literal]) => JSON.parse(literal))
  .join("");
const normalized = prompt
  .replace("{step_complete_section}", "")
  .replace(
    "{coordinator_task_control_section}",
    coordinatorControls,
  );
const unresolved = normalized
  .replaceAll("{task_id}", "")
  .replaceAll("{session_id}", "")
  .match(/\{[A-Za-z0-9_]+\}/);
if (unresolved !== null) {
  throw new Error("audited prompt still contains an unresolved placeholder");
}
const digest = `sha256:${createHash("sha256")
  .update(normalized)
  .digest("hex")}`;
if (digest !== EXPECTED_DIGEST) {
  throw new Error(`expected ${EXPECTED_DIGEST}, observed ${digest}`);
}
process.stdout.write(`${commit} ${digest}\n`);
