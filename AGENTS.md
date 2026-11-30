# Agent guide for Bot World

Read `README.md` and `PRIVACY.md` first for architecture, room signals, configuration, and privacy guarantees.

## Layers

- `src/feed/` — reader. Node-only. Reads the local Grok Bot persistence cache (`sand-client-persistence/` and `dune-reliability/sessions/`) strictly read-only. It **never returns message text** (no `text`, `content`, `body`, prompts, responses, automation names/IDs, or attachment names/paths); it returns only safe metadata (ids, names, avatar fields, timestamps, entry kinds, roles, agent refs, event types, widget-answered flags, and weekly usage numbers).
- `src/state/` — pure state model. No I/O. Turns reader output into one state per bot (`working`, `waiting`, `idle`, `off`, `collaborating`), optional room-visit activity, peers, and external packages.
- `src/server/` — local HTTP endpoint on `127.0.0.1` only. Serves `/api/world`, `/api/avatars/:botId`, `/api/town`, and optional static UI files with a strict `Host` allowlist. Never binds any non-loopback interface.
- `src/world/` — Pixi.js renderer and in-world editors (browser). Draws the world from the local endpoint's JSON. No Node or Electron imports.
- `src/desktop/` — Electron main process wrapper. Runs the server in-process on loopback and hosts the sandboxed renderer window (`contextIsolation: true`, `nodeIntegration: false`).
- `src/shared/` — pure shared helpers and types safe for both Node and browser (no Node I/O).

Dependencies point one way: `world` → (HTTP) → `server` → `state` → `feed`, with `desktop` wrapping `server` in-process and `shared` available to all layers.

## Rules

- **Respect `privacy.rosterOnly`**: never open, read, or `stat` transcript replica files for any bot ID configured in `privacy.rosterOnly`. Roster-only bots expose only id, name, avatar, and roster timestamps — never peers, visits, or parcels.
- **Never expose real message content**: never read, store, log, include in error messages, or return message text or other private payloads from any bot. All test fixtures must be synthetic.
- **Loopback only**: the server must bind `127.0.0.1` only. Default ports are `4310` (`pnpm serve`), `4311` (`pnpm dev`), and `4320` (`pnpm start` / `pnpm app`, with free loopback fallback). Optional extra fallback avoid-ports can be configured in gitignored `bot-world.local.json`, `BOT_WORLD_RESERVED_PORTS`, or `--reserved-ports`.
- **Keep user data untouched in tests**: never write to or rely on real `data/` files in tests; always use temporary directories and temp files (`townFile`, `avatarsFile`, `configFile`, `localConfigFile`).
- **Stop every process you start**: clean up any spawned servers, Electron instances, or background processes before finishing.
- **Keep checks and types strict**: never weaken, skip, or delete tests to make them pass, and never use `as any`, `as unknown as`, or lint disables to quiet the typechecker or linter.
- **Verify changes**: run `pnpm typecheck`, `pnpm lint`, and `pnpm test` before declaring work complete.
