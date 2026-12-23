## What and why

<!-- One or two sentences. -->

## Scope

Touches:

-

Must not touch (anything outside the task's scope; name the paths):

-

`git diff --stat origin/main...` shows only the files under "Touches": yes / no (explain)

## Checks changed

<!-- "None", or list each changed test, check, allow-list, baseline or threshold, and say what changed and who OK'd it.
     Weakening a check (a looser assertion, a skip, a raised ratchet baseline, a wider allow-list) needs the owner's OK in writing here. -->

None

## Proof of no behaviour change

<!-- Commands you ran and what they showed before and after. For a feature, say so and give the proof of the new behaviour instead. -->

```sh
# before (on main)

# after (on this branch)
```

- `pnpm check:static`: pass / fail (paste the ratchet table if it moved)
- `pnpm test -- <files>`: which files, pass / fail
- CI (`check`, `browser`) on the last commit: pass / fail
- Migration: none (a PR with a migration needs the owner's OK, see CONTRIBUTING.md)
- Pinned prompt/policy hashes unchanged: yes / no (explain)

## Docs updated

<!-- The docs this change makes wrong, and the commit that fixes them; or "no doc says anything about this". -->
