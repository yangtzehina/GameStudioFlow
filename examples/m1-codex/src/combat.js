function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

export function resolveIncomingAttack(state, input) {
  if (input.action === "guard") {
    return {
      ...state,
      stamina: clamp(state.stamina - 5, 0, 100),
      outcome: "blocked",
    };
  }

  return {
    ...state,
    health: clamp(state.health - input.damage, 0, 100),
    outcome: "hit",
  };
}
