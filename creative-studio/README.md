# Creative Studio for Buzz

Run [Creative Studio](https://github.com/Lucas10-ctrl/creative-studio) directly inside a native Buzz dock tab without leaving Buzz, with native Buzz agent tools and optional automatic wake routing for Hermes, Antigravity, Claude, Codex, or Goose Buzz agents.

## Prerequisites

1. Clone and bootstrap Creative Studio at `~/Documents/GitHub/creative-studio` (or set `STUDIO_REPO` to a custom path), checked out on the `feat/buzz-plugin` branch (with Node 24+ and pnpm 11):
   ```sh
   cd ~/Documents/GitHub/creative-studio
   pnpm run bootstrap
   pnpm run build:buzz
   ```

## Install in Buzz

1. Open **Settings → Plugins → Manage plugins → Add**.
2. Either choose **Browse** and pick this `creative-studio` folder (recommended for local development), or **import from a Git or GitHub repository** (`Lucas10-ctrl/Buzz-plugins`, branch `creative-studio`).
3. Review the declared `studio-ui` and `studio-bridge` process permissions and select **Install plugin**.
4. Click **Creative Studio** in Buzz's dock/top bar.

## Agent integration & Send-to-Agent routing

- All local Buzz agents receive two compact tools:
  - `creative_studio_tools` — search Creative Studio's MCP tools and workflows, or inspect one tool's full schema.
  - `creative_studio_call` — run any Creative Studio tool (pages, products, static ads, scripts, videos, Canvas, Meta, research) as an agent while preserving owner-only approval boundaries for Keys and Paid Jobs.
- Open **Settings → Creative Studio** in Buzz (or click the agent pill inside Creative Studio's top nav) to select your target Buzz agent (Hermes, Antigravity, Claude, Codex, or Goose). Requests from Studio buttons are sent automatically to that agent in a direct message — no channel ID needed.

## Rebuild after editing Studio's frontend

Whenever you update Creative Studio's web UI (`src/web/`), run:

```sh
cd ~/Documents/GitHub/creative-studio
pnpm run build:buzz
```

Then click **Reload UI** in **Settings → Creative Studio** (or reopen the tab).
