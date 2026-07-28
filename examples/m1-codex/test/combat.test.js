import assert from "node:assert/strict";
import test from "node:test";

import { resolveIncomingAttack } from "../src/combat.js";

test("guard spends stamina and prevents damage", () => {
  assert.deepEqual(
    resolveIncomingAttack(
      { health: 80, stamina: 30 },
      { action: "guard", damage: 20 },
    ),
    { health: 80, stamina: 25, outcome: "blocked" },
  );
});

test("an unguarded attack deals damage without changing stamina", () => {
  assert.deepEqual(
    resolveIncomingAttack(
      { health: 80, stamina: 30 },
      { action: "none", damage: 20 },
    ),
    { health: 60, stamina: 30, outcome: "hit" },
  );
});
