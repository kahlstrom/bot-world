# Privacy

Bot World runs completely locally on your machine. Nothing is sent anywhere — there is no telemetry, analytics, crash reporting, update checking, or outbound network traffic.

## What is read

Bot World reads files strictly **read-only** from your local Grok Bot desktop data folder (`~/Library/Application Support/Grok Bot` on macOS, `%APPDATA%\Grok Bot` on Windows, `$XDG_CONFIG_HOME/Grok Bot` or `~/.config/Grok Bot` on Linux, or the path configured in `grokBotDataDir`):

- **Roster slice** (`sand-client-persistence/*.blob` decoded as `*.roster.last-roster`)
- **Transcript replica slices** (`sand-client-persistence/*.blob` decoded as `*.transcript.replicas.<botId>`) — skipped entirely (never opened or `stat`ed) for any bot listed in `privacy.rosterOnly`
- **Weekly usage cache slice** (`sand-client-persistence/*.blob` decoded as `*.weekly-usage.cache` or `weekly-usage.cache`)
- **Session heartbeat files** (`dune-reliability/sessions/*.running.json`)

Bot World also reads `data/bot-world.config.json` (read-only) and reads/writes `data/avatars.json` (saved avatar appearance choices) and `data/town.json` (saved map layout) in the local `data/` folder — or Electron's `userData` folder in packaged builds when the repository `data/` folder is missing (alongside local window bounds and tray settings).

## How replica files are handled in memory

Grok Bot stores each bot's transcript replica as a single JSON file on disk. For bots not listed in `privacy.rosterOnly`, Bot World reads and parses that whole replica JSON file in memory inside `src/feed/` so it can inspect the entry list.

Only the safe metadata listed below is extracted and kept. All message text, prompts, tool outputs, widget answers, automation names and IDs, attachment names and file paths, and all other payloads stay inside the feed reader (`src/feed/`), are discarded immediately after parsing, and are never stored, logged, included in error messages, or returned by the local HTTP API.

## What is kept

- **Roster:** bot `id`, `name`, avatar fields (`avatarColor`, `avatarShape`, `avatarVersion`, `avatarPhoto.key`), timestamps (`createdAt`, `lastActivityAt`), and the `awaitingUserResponse` boolean.
- **Transcript entries:**
  - entry `kind`, `role`, and `timestampMs`
  - agent references (`fromAgent` / `toAgent` `id` and `name`)
  - whether a widget entry was answered (`widgetAnswered` boolean)
  - for `kind: "event"` entries: `event.type` only (actions, automation names, IDs, schedules, and all other event fields stay inside the reader)
  - for `kind: "user-attachment"` entries: only the presence of the attachment (`kind` and `timestampMs`); attachment names, file paths, types, and contents stay inside the reader
- **Weekly usage:** only `percentUsed` and `nextResetMs` from `value.reading.usage`. Cache freshness timestamps (`readAtMs` and `expiresAtMs`) are held only in the in-memory slice cache inside `src/feed/` to re-check freshness each poll, and are never written to disk, returned by `/api/world`, or displayed. On-demand spend (`onDemand.usedCents` / `onDemand.limitCents`), plan labels, `wouldRefuseSend`, and all other usage fields are never read, returned by the API, or displayed.
- **Heartbeat:** `heartbeatAtMs` timestamp only.

## Roster-only bots

Any bot ID added to `privacy.rosterOnly` in `data/bot-world.config.json` is treated as roster-only:

- Its transcript replica files are never opened or `stat`ed.
- It appears in Bot World only with its name and avatar — never with peers, activity visits, or parcels.

## Saved town layout

If you edit the map, Bot World saves your layout locally to `data/town.json` (or Electron's `userData/town.json` fallback). This file stores the town layout — grid dimensions, room placements, path tiles, and outdoor decor — plus the bot id assigned to each home. It never stores bot names, messages, or activity. On first load of an older v1 town file, a one-time migration fills these assigned bot ids from the current roster, including roster-only bots. The file stays strictly local on your machine and is served only over `127.0.0.1`.

## Local server isolation

The HTTP server binds `127.0.0.1` only (refusing any other host) and rejects requests whose `Host` header is not an allowed loopback origin. No data leaves your machine.
