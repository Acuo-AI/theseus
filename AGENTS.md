# Theseus

Keep the package portable. The example and its tests must run without an application, credentials or a model server. Keep benchmark data, personal paths and issue identifiers out of tracked files.

## Working on a change

Use the global worktree workflow. Start from `main` in a dedicated worktree under `.worktrees/`. Keep the spec and implementation plan in the project tracker. Follow [CONTRIBUTING.md](CONTRIBUTING.md) for setup and hook installation.

Run the following before pushing.

- `mise run check` verifies formatting, lint, types, the build and the installed package.
- `mise run ci` repeats the pull request job from a locked install.
- `mise run security` runs Semgrep and npm audit.

## Completion gate

1. Observe successful GitHub Actions checks on Linux, macOS and Windows for the current pull request head.
2. Obtain an independent adversarial review of the diff against the acceptance criteria. The reviewer must post an approval in the project tracker. Resolve any requested changes and repeat review on the updated diff.
3. Verify that branch protection requires the pull request and all three checks on `main`, including for admins. Keep the pull request open if enforcement is unavailable.
4. Squash merge through the protected pull request. Verify the merged revision from a clean checkout with the README commands, including the example and its output.
5. From outside the worktree, use the global cleanup helper with the observed squash commit and an external manifest. Inspect the dry run, apply only when eligible and verify removal. Preserve blocked work and report the reason.
6. Record the checks, review, merge, post-merge example and cleanup in the project tracker before closing the issue.

The repository is public. Use descriptive branch names and Conventional Commits. Keep issue keys and tracker links out of branches, commits, pull requests and tracked files. Keep the package private. Publication requires a separate owner decision.
