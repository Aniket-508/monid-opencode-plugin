# Monid for OpenCode

Search the [Monid catalog](https://monid.ai/tools), see what a call is expected to cost, and approve paid work without leaving OpenCode's terminal.

![Monid workspace in OpenCode with example data](assets/workspace.svg)

[Overview](OVERVIEW.md) · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/Aniket-508/monid-opencode-plugin/issues/new/choose)

## Install

Requires OpenCode **2.1.2** and the Monid CLI **0.2.0** on the machine running the OpenCode server. Add a workspace key from the [Monid dashboard](https://app.monid.ai/access/api-keys) on that machine; the TUI never asks for the key.

```sh
npm install -g @monid-ai/cli@0.2.0
monid keys add
```

### From a checkout

Clone this repository, then run:

```sh
npm ci
```

Add the checkout directory, not its entry file, to the server's `opencode.json(c)`:

```jsonc
{
  "plugins": [
    "/absolute/path/to/monid-opencode-plugin"
  ]
}
```

### From a GitHub release

On the server host, use `opencode plugin add 'github:Aniket-508/monid-opencode-plugin#vX.Y.Z'` with a tag from [GitHub Releases](https://github.com/Aniket-508/monid-opencode-plugin/releases). The package isn't published to npm.

### Open Monid

Open a new OpenCode UI (or reload a running server). Type `/monid` or choose **Open Monid workspace** from the command palette. `/monid-search` opens the catalog, optionally with a query. For remote sessions the plugin, Monid CLI, and credentials run on the remote server. Set `MONID_CLI_PATH` before starting the server if `monid` isn't on its `PATH`.

### Monid theme

Install [`monid.json`](themes/monid.json) on the machine running the terminal client. From a checkout:

```sh
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
mkdir -p "$config_dir/themes"
cp themes/monid.json "$config_dir/themes/monid.json"
```

Use **Open settings → Theme → Monid**, or merge `"theme": { "name": "monid", "mode": "system" }` into `cli.json`. Both light and dark are included. The plugin also works with other OpenCode themes.

## Workspace

### Find a tool

![Monid catalog search in OpenCode with example results](assets/catalog.svg)

Search by task or provider. Inspect the endpoint, fill in guided fields or enter raw JSON, and get a free quote. **Review and approve** shows the exact input and estimate before submitting. The quote shows the result, receipt, and reported charge. Reopen a quote by ID from the catalog.

### Plan a Flow

Choose **Flows → Plan a Flow**, enter a task, then pick a planning CLI and model. Or choose **Author Flow JSON** to supply the steps yourself. Review each step's inputs, prices, and result bindings before approval. Independent steps run in parallel; later steps can use earlier results. Reopen boards and receipts from **Saved flows**.

Model-assisted planning requires the selected CLI on the server host and signed in. Oh My Pi needs 19.4.1 or later; Claude Code needs `--safe-mode` support. The planner uses isolated, non-interactive runs with no tools or MCP servers. OpenCode planning does not load your OpenCode config; providers configured only there aren't available. Planning sends your task and inspected catalog records to the selected model and may incur your model provider's charges. It never submits a Monid run.

### Social, Studio, and Activity

- **Social:** Read public Reddit, TikTok, YouTube, and Instagram results at verified $0. Review usage limits or a pause after an unexpected charge.
- **Studio:** Compare two to four image or video models with the same prompt in one reviewed Flow.
- **Activity:** Inspect workspace balance, recent spend, tools, and run details. Stop an active run from its detail screen.

### Agent tools (opt in)

Set the plugin entry to an object to let OpenCode agents use `monid_discover`, `monid_inspect`, `monid_quote`, `monid_plan`, and `monid_social`:

```jsonc
{
  "plugins": [{
    "package": "/absolute/path/to/monid-opencode-plugin",
    "options": { "agentTools": true }
  }]
}
```

Use `/monid-review` from the originating session to open the agent's quote, plan, or social result. Review a session quote to grant, replace, or revoke a **$0–$5** allowance for exact USD quotes in that session and workspace. Verified $0 calls can run without a positive allowance. Flow plans always require explicit approval.

## Data and charges

Quotes are estimates, not spending caps. Approved requests send the displayed inputs to Monid and its providers. A Flow sends values between providers only along bindings shown in the plan. Quotes, Flow boards, and receipts are saved on the server under `${XDG_DATA_HOME:-$HOME/.local/share}/opencode/monid`, unless `MONID_OPENCODE_DATA_DIR` specifies an absolute path. Session review links are stored by OpenCode. Press **H** on the Monid workspace to hide IDs in the interface. Result URLs are displayed as text; the plugin does not fetch them for previews.

## Development

```sh
npm ci
npm run typecheck
npm test
```

Add a [changeset](.changeset/README.md) for user-facing changes. The release workflow uses Changesets to open a version PR, then creates the GitHub tag and release after that PR merges. To enable version PRs on a GitHub fork, allow GitHub Actions to create pull requests under **Settings → Actions → General**.

[MIT](LICENSE). Independent integration, not affiliated with Monid or OpenCode. The theme uses Monid blue from [Monid for Paseo](https://github.com/Aniket-508/monid-paseo-plugin) and OpenCode 2.1.2 theme tokens.
