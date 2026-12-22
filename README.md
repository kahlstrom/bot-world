# Bot World

Bot World is a local isometric status world for your AI agents across [Grok Bot](https://docs.x.ai/grok-bot/get-started), **Hermes**, **OpenBot**, and **Orca** — one provider at a time or mixed together in the same town (plus a local `POST /api/providers/push` endpoint for custom tools). Each bot in your roster walks around a code-drawn, room-based town with a customizable pixel-art avatar whose location, movement, and visual cues reflect its live activity — powered strictly by local read-only metadata, with nothing sent over the network.

## Capabilities

### Live roster and status feed

Bot World polls your enabled local bot providers (**Grok Bot**, **Hermes**, **OpenBot**, **Orca**, and optional loopback `http-push`) read-only every 5 seconds to track your roster, bot states, peers, and provider health. Toggle providers, daily social interaction caps (`0` to `288`/day with a 5-minute minimum interval), and map panel visibility (`World Log` / `Town Social`) live from the **Settings** drawer (gear icon to the right of `Edit map`). When more than one provider is active, avatars display a provider badge. Every bot is shown in one of six visible states using both color and shape cues:

- **Working** — an unanswered inbound message within the last 15 minutes (extended by a 5-minute hold after each mid-turn `send-message` entry until an assistant reply arrives), or a live entry in the [job registry](#job-registry); sits at an office desk with an active ring.
- **Collaborating** — a bot-to-bot handoff within the last 10 minutes; gathers in the Meeting Room with a link line between peers.
- **Waiting** — awaiting a user response or an unanswered widget; sits in the CEO Office when present (or on a park bench otherwise) with a `!` badge.
- **Idle** — active within the last 24 hours; relaxes on a park bench with occasional short strolls.
- **Off** — no activity for 24 hours; stands dimmed beside its bed in its assigned home (or sleeps in the Park if unassigned) with a `z` indicator.
- **Feed stale** — every enabled provider is closed or stale; avatars dim, hold their last known positions, and a stale-feed banner appears (if only a subset of providers is degraded, the rest stay live and the footer notes the degraded provider).

#### What is not detectable locally

Because Bot World uses metadata only and never reads message text, two kinds of activity cannot be separated from local cache data:

- **Email to the agent inbox** — inbound emails leave no local metadata in the transcript cache and do not trigger Post Office visits. Automated alerts arriving as messages from another roster bot also look identical to normal bot-to-bot messages and are not shown separately.
- **Routine runs** — the cache records routine configuration changes (`automation-changed`, shown at the Clock Tower), but scheduled routine *runs* themselves leave no distinct local marker.

### Job registry

External agent CLIs, coding tools, or scripts can report active work through Bot World's generic local job registry so their bot stays `working` while a command runs.

#### Wrapper usage (`bot-world-job`)

Wrap any CLI command with `bot-world-job` (exposed via `package.json` `bin` and `bin/bot-world-job`):

```sh
bot-world-job --bot "<name or id>" [--label <text>] -- <command...>
```

Examples:

```sh
# Match a bot by exact roster name
bot-world-job --bot "My Bot" --label build -- some-agent-cli run --task "fix tests"

# Match a bot by roster ID
bot-world-job --bot 00000000-0000-4000-8000-000000000001 --label review -- my-agent --check

# Run directly from a local checkout
./bin/bot-world-job --bot "My Bot" --label test -- pnpm test
```

`bot-world-job` writes a job file with its own PID, spawns `<command...>` with inherited stdio, forwards `SIGINT`, `SIGTERM`, and `SIGHUP` to the child, removes the job file on exit, and mirrors the child's exit code (or terminating signal).

#### Registry contract and `BOT_WORLD_JOBS_DIR`

Tools or scripts can also write job files directly:

- **Directory** — `~/.bot-world/jobs/` (`0700`). Set the `BOT_WORLD_JOBS_DIR` environment variable to override this location for both the wrapper and Bot World (there is no config-file key, so both always agree on one path).
- **Files** — one `*.json` file per running job (`0600`), written atomically (temp file + rename in the same directory), at most **4 KB**.
- **Schema (`1`)** — JSON object with no extra keys, no message text, and no command or arguments:

```json
{
  "schema": 1,
  "botId": "00000000-0000-4000-8000-000000000001",
  "botName": "My Bot",
  "pid": 12345,
  "startedAt": 1700000000000,
  "label": "build"
}
```

- At least one of `botId` or `botName` is required (`pid` must be a positive integer; `startedAt` is a Unix timestamp in milliseconds; `label` is optional and at most 80 characters and never leaves the reader).
- **Matching** — `botId` matching a roster bot ID wins; otherwise `botName` must match a single roster bot's exact, case-sensitive name (unknown or ambiguous names are ignored). Bots listed in `privacy.rosterOnly` are always ignored and remain strictly `idle` or `off`.

#### Liveness, 6-hour cap, and precedence

- **Liveness** — a job file counts only while `process.kill(pid, 0)` succeeds (or returns `EPERM`, meaning the process exists), `startedAt` is no more than **6 hours** old (bounds stale files if a PID is reused after a crash), and `startedAt` is no more than **1 minute** in the future (clock-skew limit).
- **State rules** — a bot with one or more live jobs shows as `working` with `since` set to its oldest live `startedAt` (visits and gym breaks follow the normal `working` rules). `waiting` and `collaborating` still take precedence; a live job beats both the 15-minute transcript working window and the 24-hour `off` rule.
- **Read-only and tolerant** — Bot World never deletes or modifies files in the jobs directory. A missing directory means no jobs; unreadable, oversized (> 4 KB), malformed, wrong-schema, dead-PID, over-cap, or future-skewed files are silently skipped without disrupting polls.

### Place kinds and landmarks

The town is built from fixed-size modular rooms and outdoor landmarks. Adjacent non-home indoor rooms automatically join into a single building with a shared doorway. Building and landmark signs stay hidden at rest (and in edit mode) and appear when you hover over the building — for homes, the sign shows the assigned owner or **Unassigned**. **Every room type is optional**: placing a room on the map enables that activity, and removing the last room of a type disables that visit tracking until it is placed again (while keeping safe runtime fallbacks so no bot is left stuck).

| Place | Category & size | What sends a bot there | Local signal |
| --- | --- | --- | --- |
| **Office desks** | Indoor (`9×7`) | Active work | `working` state (unanswered inbound message within 15 min, held 5 min after mid-turn `send-message` entries, or a live [job registry](#job-registry) entry) |
| **Meeting Room** | Indoor (`4×7`) | Bot-to-bot collaboration | `collaborating` state: `fromAgent` / `toAgent` referencing another roster bot within 10 min |
| **Corridor** | Covered link (`1×9`) | Connecting indoor wings | Walkable covered connector between adjacent office rooms and wings |
| **Review Desk** | Indoor (`5×5`) | Reviewer handoffs | Message handoff within 10 min involving a bot in `roles.reviewer` (brings both bots; stays quiet if no reviewer is configured) |
| **Post Office** | Indoor (`5×5`) | External inbound items only | Inbound `message` whose `fromAgent` is **not** a roster bot: a parcel appears on the counter and travels to the recipient (visible for 3 min) while the recipient walks over to pick it up (2 min visit); stays quiet when nothing external arrives |
| **Library** | Indoor (`5×5`) | Reading / reviewing a file or image | `user-attachment` entry within 5 min |
| **Clock Tower** | Outdoor landmark (`5×5`) | Routine / schedule changes | `event` with `type: "automation-changed"` within 3 min (see [Clock Tower](#clock-tower)) |
| **Gym** | Indoor (`5×5`) | Long-running work break | Derived: 3-minute break at each 60-minute mark of continuous `working` time (`since`) |
| **Café** | Indoor (`5×5`) | Periodic meal break | Derived: 3-minute break after every 12 non-handoff outbound assistant messages in a rolling 24-hour window (active, non-waiting bots only) |
| **CEO Office** | Indoor (`8×7`, max 1) | Awaiting a user response | When present, `waiting` bots sit on its couches and chairs; when absent they sit in the Park (or open walkable tiles if no Park is placed). Higher visit activities still outrank waiting; the Café stays skipped |
| **Usage Vault** | Outdoor landmark (`4×4`, max 1) | Account weekly usage (display only) | Visualizes `percentUsed` and `nextResetMs` from the local weekly-usage cache (see [Usage Vault](#usage-vault)) |
| **Park** | Outdoor (`11×8`) | Waiting, relaxing, or sleeping without a home | `waiting` (when no CEO Office is placed) and `idle` bots sit on benches around the fountain and trees (idle bots take occasional short strolls); unassigned `off` bots also sleep here |
| **Homes** | Indoor (`5×5` house on `8×8` plot) | Dormant / off duty | User-placed houses each assignable to one bot (hover a house to see its sign with the owner or **Unassigned**); assigned `off` bots stand beside their bed |

When multiple visit signals overlap, priority is **Review Desk > Post Office > Library > Clock Tower > Gym > Café**. `Off` and `privacy.rosterOnly` bots never visit; `waiting` bots skip the Café so a bot blocked on you stays in the CEO Office (when placed) or the Park. A room visit only moves the avatar — its state label, color, and legend count stay unchanged.

### Usage Vault

The **Usage Vault** is an optional outdoor `4×4` armored bank vault (no room walls, at most one per town, display only). It holds 100 procedural gold coins arranged in 10 stacks of 10:

- One coin disappears per percent of included weekly usage spent (`percentUsed`), with a near-empty warning at 90% or higher, and all coins refill at `nextResetMs`.
- Hovering shows its building sign along with a tooltip displaying the percent used and reset time.
- If the weekly usage cache is missing, invalid, or stale, the vault shows a sealed unknown state (`?`).
- The weekly usage cache is read only when a Usage Vault is placed on the map; on-demand spend and plan labels are never read or displayed.

### Clock Tower

The **Clock Tower** is an optional outdoor `5×5` grass landmark (no walls, no schedule boards) with a centered tall clock tower surrounded by a flower-bed ring and an open perimeter grass walkway — separate from the Park. Bots walk over for 3 minutes when a transcript records an `automation-changed` event.

### Avatars & camera

Bot World renders 18 pixel-art base bodies (`race` × `sex` × `build`) with runtime palette swapping for `skin`, `hair`, and `clothing`, uniform `height` scaling (`short`, `medium`, `tall`), and a procedural fallback.

- Click any bot to open the in-world avatar editor with live preview and customize its `race`, `sex`, `height`, `build`, `hair`, `skin`, and `clothing`.
- Default appearances are deterministic from bot ID and can be overridden in config; in-world edits are saved locally in `data/avatars.json`.
- Drag to pan, scroll or pinch to zoom, and double-click to reset the camera.

### Map editor

You can rearrange the town layout directly inside Bot World (in both the browser UI and the Electron desktop app):

- **Enter edit mode** — the status legend (along with the updated timestamp and any status or warning banners) lives in a full-width footer at the bottom of the window (wrapping on narrow windows, with the map fitted above it). Click **Edit map** at the right end of the footer to open the editor panel. Bots keep running underneath while you edit, and building signs stay hidden while in edit mode. The editor opens on the **Rooms** tab and is organized into three tabs (**Rooms**, **Placements**, and **Assign**); switching tabs never changes your draft, active tool, or selection.
- **Rooms tab (room stamps and Expand map)**:
  - **Place rooms (including homes)** — choose any fixed-size room or landmark stamp (sorted A–Z, including **Home**) and hover over the map for a ghost preview (green when valid; red with a reason when blocked). Click to place and drag to pan. Adjacent non-home indoor rooms automatically join into a single building. To remove any placed room — including a home or the last room of a type — use **Erase** on the **Placements** tab.
  - **Expand map** — choose a direction (**N**, **E**, **S**, **W**, or **All**) and an integer number of squares from **1 to 50**, then click **Expand**. Expanding **W**, **N**, or **All** shifts existing rooms, paths, decor, and home plots so everything keeps its relative position. Map width and height are capped at **256×256** tiles.
- **Placements tab (tools, walls, floors, floor look, outdoor decor, and objects)**:
  - **Tools** — **Door**, **Erase**, **Partition**, **Path**, and **Rotate**. Use **Path** and click or drag across tiles to paint paths, or use **Erase** to click or drag to clear tiles (while painting or erasing, pan with **Shift + drag** or middle-/right-drag). **Erase** removes decor or objects on the clicked tile first, then a room, then a floor or path, so erasing decor in the Park does not remove the Park.
  - **Rotation** — when placing an object or outdoor decor, press **R** or click **Rotate (R)** to turn the placement ghost clockwise (**N → E → S → W**). Use the **Rotate** tool and click a placed item to turn it 90° clockwise in place; a blocked rotation is refused with a reason, and seats and assigned bots follow the item.
  - **Walls** (beside **Door** and **Partition**) — use **Wall** to click a tile edge and place or erase a wall segment separately from floors (painting or erasing floors never adds or removes a stored wall). **Blank** / **Window** and **Palette** apply to new walls, and **Restyle** applies them to any existing wall, including outer walls. Tall windowed walls draw framed windows, windows on low walls show as a glass band, and south/east walls stay hidden by the cut-away view.
  - **Floors** — paintable floor surfaces sorted A–Z (click or drag to paint).
  - **Floor look** (beside **Floors**) — pick **Wood**, **Tile**, **Carpet**, or **Stone**, a color from the swatches or a 6-digit **Hex** code (or both), and click or drag to paint tiles, or use **Default look** to clear it. A floor look changes only the look, never the room type.
  - **Outdoor** (outdoor decor) — **Flowerbed**, **Lamp post**, and **Tree** (`1×1`, sorted A–Z), placed on open grass or inside the Park (off paths, indoor/corridor rooms, home `7×7` reserves, furniture, seats, and other decor).
  - **Objects** — placeable stations and furniture grouped by role category (sorted A–Z, with role-less items under **Decor** last, and sorted A–Z within each category), including **Waiting for Response chair** and **Waiting for Response sofa** seats.
- **Assign tab (station and home assignments)** — contains the **Assign** tool (click an assignable station on the map to select it), a role filter, and the station assignments list to assign a specific bot to a home/bed or other role station, or switch it back to **Unassigned**. Hovering a home shows its sign with the owner's name (or **Unassigned**). A bot already assigned to one home cannot be assigned to another until unassigned first.
- **Save, cancel, and reset (on every tab)** — **Save**, **Cancel**, and **Reset to default** (along with the feedback/error messages and reset confirmation) stay visible below the tab panel on every tab. Click **Save** to write your changes; click **Cancel** (or `×`, **Edit map**, or press **Escape**) to discard unsaved edits. Click **Reset to default** and then **Confirm reset** to clear everything (rotations, placed walls, wall styles, floor looks, and any space added with **Expand map**) back to the fixed **24×24** default town (Office, Park with flowerbeds and trees, Café, one unassigned Home, and scattered street trees).

#### Map rules & storage

Every edit is checked live in the editor and re-validated by the local server on save:

- **Optional rooms** — no room type is required; removing the last room of a type disables that visit until placed again.
- **User-placed homes & `7×7` reserve** — each home requires its `8×8` plot inside the map and its `7×7` growth reserve free of rooms, paths, and decor. Each home can be assigned to at most one bot, and each bot can own at most one home.
- **No stranded bots** — every remaining room slot and doorway must stay connected in one walkable area.
- **No shrink & 256-tile cap** — normal edits never shrink `cols` or `rows`, and neither dimension may exceed **256** tiles (`256×256` max). Only **Reset to default** shrinks back to the `24×24` default town.
- **Local storage** — saved layouts and home assignments live in the gitignored `data/town.json` file (written atomically with a `schemaVersion`), storing only the town layout and assigned bot IDs (never bot names, messages, or activity). Older `data/town.json` files load unchanged (pre-v4 files migrate once on load), and the new wall-style and floor-look fields are optional; an older Bot World app that saves the town drops them. If `data/town.json` is missing, Bot World uses the default town; if it is unreadable or invalid, Bot World safely falls back to the default town, logs an error to `stderr`, shows a non-blocking warning banner, and leaves the bad file untouched until you explicitly **Save** or **Reset to default**.

### Desktop app

Bot World includes a local Electron desktop wrapper (`pnpm app`):

- Runs the HTTP server in-process on `127.0.0.1:4320` (falling back to a free loopback port if busy) and loads the UI in a sandboxed renderer (`contextIsolation: true`, `nodeIntegration: false`).
- Persists window size and position, enforces a single-instance lock, sets a macOS Dock icon, and provides a menu-bar/tray icon with **Show/Hide**, opt-in **Open at login** (off by default, available in packaged builds), and **Quit** (which stops the in-process server).
- Reads and writes `data/avatars.json`, `data/town.json`, and `data/bot-world.config.json` from the repository's `data/` folder when present, falling back to Electron's `userData` directory if missing.
- Supports ad-hoc-signed macOS packaging into `release/` via `pnpm app:pack` (no Apple Developer account or notarization required).

### Privacy and metadata-only guarantees

See [PRIVACY.md](./PRIVACY.md) for full details.

- **Local only** — the server binds `127.0.0.1` only, enforces a strict `Host` allowlist, and sends no telemetry, analytics, or outbound network traffic.
- **Read-only cache inspection** — Bot World reads Grok Bot's local cache strictly read-only:
  - **Roster** (`sand-client-persistence/*.blob` decoded as `*.roster.last-roster`) for bot IDs, names, avatar fields, timestamps, and `awaitingUserResponse`.
  - **Transcript metadata** (`sand-client-persistence/*.blob` decoded as `*.transcript.replicas.<botId>`) for entry kinds, roles, timestamps, agent references (`id` and `name`), widget-answered state, `event.type`, and the presence of `user-attachment` entries.
  - **Weekly usage cache** (`sand-client-persistence/*.blob` decoded as `*.weekly-usage.cache` or `weekly-usage.cache`, read only when a Usage Vault is placed) for `percentUsed` and `nextResetMs` only.
  - **App heartbeat** (`dune-reliability/sessions/*.running.json`) for `heartbeatAtMs` only.
- **No message text leaves the reader** — transcript replica files are parsed only inside `src/feed/` to extract safe metadata; message text, prompts, tool outputs, widget answers, automation names/IDs, attachment names/paths, on-demand spend, and plan labels are never stored, logged, or served.
- **Roster-only list** — any bot ID in `privacy.rosterOnly` shows only as name and avatar; its replica files are never opened or `stat`ed, and it never has peers, visits, or parcels.

> **Note:** Bot World reads Grok Bot's internal, unofficial local cache format. Because that format is undocumented and may change with Grok Bot updates, Bot World checks schema versions and fails loudly if an unsupported format appears.

Default Grok Bot data directory per OS (overridable via `grokBotDataDir` in config):

| OS | Default path |
| --- | --- |
| macOS | `~/Library/Application Support/Grok Bot` |
| Windows | `%APPDATA%\Grok Bot` (fallback: `~\AppData\Roaming\Grok Bot`) |
| Linux | `$XDG_CONFIG_HOME/Grok Bot` (fallback: `~/.config/Grok Bot`) |

## Requirements

- **Node.js** — with `--experimental-strip-types` support (used by the server and desktop build scripts).
- **pnpm** — `packageManager` in `package.json` is `pnpm@12.6.0`.
- **Grok Bot desktop app** — installed locally so its local cache is present on disk.
- **Operating system**:
  - **macOS** — supported and tested for running from source and local packaging (`pnpm app:pack` via `electron-builder --mac dir`).
  - **Windows and Linux** — should run from source (`pnpm install`, then `pnpm start`, `pnpm serve` + `pnpm dev`, or `pnpm app`) and derive standard per-OS Grok Bot data directories automatically (with `grokBotDataDir` available as an override), though both are currently untested. Native Windows and Linux Electron packaging and installers are future work.

## Set it up with your AI agent

Copy and paste this prompt into your coding agent to clone, configure, test, and start Bot World for you:

```text
Please set up Bot World locally on this machine:

1. Clone https://github.com/kahlstrom/bot-world and cd into the repo.
2. Read AGENTS.md (and README.md / PRIVACY.md as needed) before making changes or running commands.
3. Install dependencies with `pnpm install`.
4. Create `data/bot-world.config.json` from `bot-world.config.example.json`:
   - Keep `grokBotDataDir` as `null` unless I give you a custom path.
   - Ask me if I want to add any bot IDs to `privacy.rosterOnly`, `roles.reviewer`, or `avatars`; otherwise set them to empty lists/objects (`[]` / `{}`).
   - If I tell you about local ports to avoid during port fallback, also create `bot-world.local.json` with `reservedFallbackPorts`.
5. Run `pnpm test` and confirm all tests pass.
6. Start Bot World (`pnpm app` for the desktop app, or `pnpm start` for single-process browser mode) and confirm it starts cleanly.
7. Report back with the clone path, what you configured, the test result, and how to open or reach the running app.

Important: never commit personal configuration or local data (`bot-world.config.json`, `bot-world.local.json`, `data/`, or any other gitignored local files).
```

## Setup

### 1. Clone and install

```sh
git clone https://github.com/kahlstrom/bot-world
cd bot-world
pnpm install
```

### 2. Configure

Copy the example config into the gitignored `data/` folder, then edit it to replace the example placeholder bot IDs with your own (or leave unused lists and maps empty):

```sh
mkdir -p data
cp bot-world.config.example.json data/bot-world.config.json
```

Or pass a custom config path when starting the server directly:

```sh
node --experimental-strip-types src/server/server.ts --config /path/to/bot-world.config.json
```

If `data/bot-world.config.json` does not exist, Bot World starts with safe empty defaults (no roster-only bots, no reviewer roles, no avatar overrides, OS-default data path). Malformed JSON or unknown keys fail loudly at startup.

#### Config keys

| Key | Type | Description |
| --- | --- | --- |
| `grokBotDataDir` | `string \| null` | Optional absolute path to your Grok Bot data folder (containing `sand-client-persistence/` and `dune-reliability/sessions/`). Omit or set to `null` to use your OS default. |
| `privacy.rosterOnly` | `string[]` | Bot IDs shown as avatar and name only. Their transcript replica files are never opened or `stat`ed, and they have no peers, visits, or parcels. |
| `roles.reviewer` | `string[]` | Bot IDs assigned to the Review Desk. Recent message handoffs to or from these bots bring both participants to the Review Desk. Replaces `roles.qa` (which is rejected at startup). |
| `avatars` | `Record<string, object>` | Optional default appearance overrides keyed by bot ID. Valid fields: `race` (`human`, `dark-elf`, `dwarf`), `sex` (`female`, `male`), `height` (`short`, `medium`, `tall`), `build` (`slim`, `medium`, `stocky`), `hair` (`black`, `brown`, `blonde`, `red`, `white`, `silver`, `blue`, `purple`), `skin` (`pale`, `fair`, `olive`, `tan`, `brown`, `deep`), and `clothing` (`teal`, `crimson`, `forest`, `gold`, `violet`, `slate`, `ivory`, `rust`). Customizations saved in the in-world editor (`data/avatars.json`) take precedence over config defaults. |

#### Local fallback port overrides (optional)

When running with `--fallback` (`pnpm start` or `pnpm app`), Bot World always avoids its own dev ports (`4310` and `4311`). To avoid additional local ports on your machine, add a gitignored `bot-world.local.json` file at the repository root:

```json
{
  "reservedFallbackPorts": [5000, 5432]
}
```

You can also override the file path via `BOT_WORLD_LOCAL_CONFIG` / `--local-config <path>`, or override the port list directly via `BOT_WORLD_RESERVED_PORTS` / `--reserved-ports <port1,port2>`.

### 3. Run Bot World

#### Development (live reload)

Run the local feed server (`http://127.0.0.1:4310`) and Vite UI (`http://127.0.0.1:4311`) in separate terminals, then open `http://127.0.0.1:4311`:

```sh
pnpm serve
```

```sh
pnpm dev
```

#### Single-process browser mode

Build the UI and serve both the UI and API from one local process on `http://127.0.0.1:4320` (falling back to a free loopback port if 4320 is busy):

```sh
pnpm start
```

#### Desktop app from source (Electron)

Build the UI and desktop bundle and launch the local Electron window with an in-process server and menu-bar/tray icon:

```sh
pnpm app
```

#### macOS packaging

Build an ad-hoc-signed `Bot World.app` locally into `release/` (no Apple Developer account or notarization required):

```sh
pnpm app:pack
```

## Tests

Run the test suite, typechecker, and linter:

```sh
pnpm test
pnpm typecheck
pnpm lint
```

## License

MIT License — Copyright (c) 2026 Ken Ahlstrom. See [LICENSE](./LICENSE).
