# M1 Codex slice fixture

This tiny repository is copied to a temporary Git repository by the M1 slice.
It intentionally implements ordinary blocking but not the requested
perfect-parry rule.

The agent task is:

> Add a `parry` action to `resolveIncomingAttack`. A parry is perfect when
> `timingMs <= 100`: it deals no damage, restores 10 stamina (capped at 100),
> and returns `outcome: "perfect_parry"`. A late parry behaves like taking the
> hit. Preserve existing behavior and add tests.

The fixture has no third-party dependencies:

```bash
npm test
```

The real M1 run must start from a copied standalone Git repository. Do not point
Kandev at the GameStudioFlow checkout itself. For example:

```bash
M1_REPO="$(mktemp -d)/m1-perfect-parry"
cp -R examples/m1-codex "$M1_REPO"
git -C "$M1_REPO" init --initial-branch=main
git -C "$M1_REPO" add .
git -C "$M1_REPO" \
  -c user.name=GameStudioFlow \
  -c user.email=gamestudioflow@example.invalid \
  commit -m "chore: seed perfect parry slice"
```

Discover the default worktree profile from the local Kandev instance, then pass
both executor identifiers to the M1 CLI:

```bash
WORKTREE_PROFILE_ID="$(
  curl --fail --silent "$KANDEV_URL/api/v1/executor-profiles" |
    jq -er '.profiles[] | select(.executor_type == "worktree") | .id' |
    head -n 1
)"

npm --workspace @gamestudioflow/workflow-bridge run m1:slice -- \
  --repo "$M1_REPO" \
  --workspace-id <workspace-id> \
  --workflow-id <workflow-id> \
  --workflow-step-id <workflow-step-id> \
  --profile-id "$KANDEV_AGENT_PROFILE_ID" \
  --executor-id exec-worktree \
  --executor-profile-id "$WORKTREE_PROFILE_ID"
```

The source repository must remain unchanged. Agent edits belong in the
Kandev-owned session worktree, and the coordinator fails closed if that
worktree cannot be proven. `KANDEV_AGENT_PROFILE_ID` is required by the Bridge;
the optional CLI flag, when supplied, must match it exactly.
