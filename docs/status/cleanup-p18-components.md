# Recursive test discovery and frontend component tests

The existing serial Node test command now passes five quoted `**/*.test.ts` patterns to Node. The shell no longer
expands the patterns. Files directly under a root still run, as do tests in feature directories. Shared
`apps/player-web/tests/components/fake-dom.ts` remains at the component root and is not a test.

## Discovery at ccc3beb4

Before moving files, the original command's expanded arguments, the Node runner's file inventory, Node's recursive
glob matches and a recursive directory walk agreed: 168 unit, 151 integration, 5 e2e, 5 load and 83 component files.
The sorted 412 paths (repository-relative, LF terminated) had SHA-256
`f3e456fa6a5634b42f73f3d211588a90b91b0c945f6870beaa70418d5d137b8b`.
A separate temporary tree exercised the new command with a flat, one-level and two-level test under each root.
It ran all 15, excluding nonmatching files and a sixth directory.

## Moves

All 83 component files kept their basenames. The new directories are account, player-chat, player-appearance,
cocreation, cast, character-workbench, admin-preview, admin-ui, admin-access, admin-operations and admin-models.
The other 329 paths did not change. The complete move list is available with
`git diff --name-status --find-renames --diff-filter=R origin/main...HEAD -- apps/player-web/tests/components`.

After applying that mapping, the recursive inventory matched exactly. TypeScript syntax trees agreed after
normalizing path operands to their resolved targets: 426 relative static imports, 5 dynamic imports, 25 URL
references and 2 directory joins. Direct `assert.*` call counts stayed at 4,207 in component tests and 18,958
across the five roots. These are measurements of this change, not discovery limits.
