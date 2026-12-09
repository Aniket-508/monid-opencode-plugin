# Monid for OpenCode

Search the [Monid catalog](https://monid.ai/tools), see what a call is expected to cost, and approve paid work from OpenCode Desktop or the terminal.

<img src="assets/desktop-catalog.webp" width="500" alt="Monid catalog in OpenCode Desktop's dark theme with example prices">

[More screenshots](#screenshots)

[Overview](OVERVIEW.md) · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/Aniket-508/monid-opencode-plugin/issues/new/choose)

## Install

Use OpenCode **2.5.0** for Desktop GUI support. The terminal workspace also works on **2.1.2**. Both use the Monid CLI **0.2.0** on the machine running the OpenCode server. Add a workspace key from the [Monid dashboard](https://app.monid.ai/access/api-keys) on that machine; the plugin never asks for the key.

```sh
npm install -g @monid-ai/cli@0.2.0
monid keys add
```

### From a checkout

Clone this repository, then run:

```sh
npm ci
npm run build:gui
```

Add the checkout directory, not its entry file, to the server's `opencode.json(c)`. Use the global config for Desktop:

```jsonc
{
  "plugins": [
    "/absolute/path/to/monid-opencode-plugin"
  ]
}
```

### From a GitHub release

On the machine running OpenCode Desktop or the terminal's server, use `opencode plugin add 'github:Aniket-508/monid-opencode-plugin#vX.Y.Z'` with a tag from [GitHub Releases](https://github.com/Aniket-508/monid-opencode-plugin/releases). Desktop requires a release that includes its GUI bundle. The package isn't published to npm.

### Open Monid

- **Desktop:** Open a session and click **Monid** in its header. You can also use the side panel's **+** menu or run `/monid` from the composer command menu. `/monid-review` opens the current session's quotes and runs. If Monid is missing, check **Settings → Extensions → Plugins**. Desktop loads the GUI from its own background server; a remote session also needs the Monid server plugin and CLI on that remote machine.
- **Terminal:** Type `/monid` or choose **Open Monid workspace** from the command palette. `/monid-search` opens the catalog, optionally with a query.

If `monid` isn't on the server's `PATH`, set `MONID_CLI_PATH` to its absolute path before starting OpenCode.

### Monid theme

**Desktop:** In **Settings → Appearance → Theme**, select **Monid**. The panel also follows other Desktop themes.

**Terminal:** Install [`monid.json`](themes/monid.json) on the machine running the terminal client. From a checkout:

```sh
config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
mkdir -p "$config_dir/themes"
cp themes/monid.json "$config_dir/themes/monid.json"
```

Use **Open settings → Theme → Monid**, or merge `"theme": { "name": "monid", "mode": "system" }` into `cli.json`. Both light and dark are included. The plugin also works with other OpenCode themes.

## Screenshots

Captured in OpenCode Desktop and the terminal with an isolated example workspace. The displayed prices and balance are fixture data.

| Quote review | Studio |
| --- | --- |
| <img src="assets/desktop-quote.webp" width="340" alt="Desktop showing a $0.004 quote with exact inputs and a separate approval button"> | <img src="assets/desktop-studio.webp" width="340" alt="Desktop Studio showing two image models and their per-call prices"> |

**Terminal workspace**

<img src="assets/terminal-workspace.webp" width="680" alt="OpenCode terminal showing the Monid balance and shortcuts for catalog, Flows, Social, Studio, Activity, and Reviews">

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

Quotes are estimates, not spending caps. Approved requests send the displayed inputs to Monid and its providers. A Flow sends values between providers only along bindings shown in the plan. Quotes, Flow boards, and receipts are saved on the server under `${XDG_DATA_HOME:-$HOME/.local/share}/opencode/monid`, unless `MONID_OPENCODE_DATA_DIR` specifies an absolute path. Session review links are stored by OpenCode. Use **Hide IDs** in Desktop or press **H** in the TUI before recording. Desktop can open result links in your browser; it does not fetch provider media automatically.

## Development

```sh
npm ci
npm run build:gui
npm run typecheck
npm run check:gui
npm test
```

Commit the rebuilt `dist/gui-experimental.cjs` when the Desktop UI changes. OpenCode does not run package install scripts, so GitHub releases ship the prebuilt bundle.

Add a [changeset](.changeset/README.md) for user-facing changes. The release workflow uses Changesets to open a version PR, then creates the GitHub tag and release after that PR merges. To enable version PRs on a GitHub fork, allow GitHub Actions to create pull requests under **Settings → Actions → General**.

[MIT](LICENSE). Independent integration, not affiliated with Monid or OpenCode. The themes use Monid blue from [Monid for Paseo](https://github.com/Aniket-508/monid-paseo-plugin).
