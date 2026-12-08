# Monid for OpenCode

Find Monid tools, inspect their prices, and approve individual calls or multi-step Flows from OpenCode's terminal. This is an independent integration, not affiliated with Monid or OpenCode.

Open `/monid` to search the catalog, draft a Flow, compare models in Studio, read public social data through verified-free tools, or inspect workspace spending and run history. The optional Monid theme supplies matching light and dark palettes.

## Requirements

Requires OpenCode 2.1.2 and Monid CLI 0.2.0. Configure a Monid workspace key on the machine running the OpenCode server. The plugin does not install the CLI or ask for the key. For model-assisted planning, sign in to OpenCode, Claude Code with safe mode, or Oh My Pi 19.4.1 or later on that machine. See the [setup guide](README.md#install).

## Data and charges

- Catalog queries go to Monid. Planning sends your task and inspected catalog details to the chosen model provider. The planner runs without tools or MCP servers and submits no Monid run; model usage may incur charges.
- Approved inputs go to Monid and the selected providers. A Flow passes data between steps only along reviewed bindings. Quotes are estimates, not spending caps. Agent tools are opt-in; a session allowance can authorize eligible exact USD quotes without another confirmation.
- The OpenCode server stores quotes, Flow boards, and run receipts. The TUI can hide IDs and does not fetch remote result URLs for previews.
