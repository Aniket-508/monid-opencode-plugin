# Monid for OpenCode

Find Monid tools, inspect their prices, and approve individual calls or multi-step Flows in OpenCode Desktop or the terminal. This is an independent integration, not affiliated with Monid or OpenCode.

Open the Monid session panel on Desktop or use `/monid` in the terminal to search the catalog, draft a Flow, compare models in Studio, read public data through verified-free social tools, or inspect workspace spending and run history. Both surfaces have a Monid theme with light and dark palettes.

## Requirements

Requires OpenCode Desktop 2.5.0 for the GUI, or OpenCode 2.1.2 or later for the terminal workspace, plus Monid CLI 0.2.0. Configure a Monid workspace key on the machine running the OpenCode server. The plugin does not install the CLI or ask for the key. For model-assisted planning, sign in to OpenCode, Claude Code with safe mode, or Oh My Pi 19.4.1 or later on that machine. See the [setup guide](README.md#install).

## Data and charges

- Catalog queries go to Monid. Planning sends your task and inspected catalog details to the chosen model provider. The planner runs without tools or MCP servers and submits no Monid run; model usage may incur charges.
- Approved inputs go to Monid and the selected providers. A Flow passes data between steps only along reviewed bindings. Quotes are estimates, not spending caps. Agent tools are opt-in; a session allowance can authorize eligible exact USD quotes without another confirmation.
- The OpenCode server stores quotes, Flow boards, and run receipts. Both interfaces can hide IDs. Desktop opens result URLs on request and does not download previews automatically.
