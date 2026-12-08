# Changesets

Run `npm run changeset` for user-facing changes. Select `monid-opencode-plugin`, choose the version bump, and describe the change in user terms. Include the generated file in your pull request.

On `main`, the release workflow collects pending changesets in a version PR. Merging that PR creates a Git tag and GitHub release; this package is not published to npm.

See the [Changesets guide](https://github.com/changesets/changesets/blob/main/docs/common-questions.md).
