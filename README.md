# Chess

A server-wide chess client. Two players play live, turn-based games; every
game is saved so you can leave and resume it later, and finished games feed a
shared ELO leaderboard that pops open in the right sidebar.

An UnCorded plugin. This folder's name (`chess`) is the plugin's slug
and must not change — it is the plugin's identity everywhere.

## Features

- **Live 2-player chess** — the backend (chess.js) validates every move, so
  play is always legal and in-turn. Check, checkmate, stalemate, the 50-move
  rule, threefold repetition and insufficient-material draws are all detected.
- **Resume anywhere** — full game state lives in SQLite, so closing the panel
  (or a server restart) never loses a game. Your in-progress games are listed
  in the lobby, ready to continue.
- **Create-game modal** — start an open challenge as White, Black, or a random
  colour; the first player to join takes the other side.
- **Server-wide leaderboard** — ELO ratings (start 1200) with W/L/D records,
  opened into the right sidebar rail from the panel header.
- **Polished UI** — piece-slide animations, last-move and check highlights,
  legal-move dots, captured-piece tallies, draw offers, resignation, and a
  live move list. Fully theme-aware via the shell's `--uncorded-*` tokens.

## How it fits together

| Piece | Role |
| --- | --- |
| `migrations/002_chess.sql` | `games`, `moves`, `stats` tables (drops the scaffold's `visits`). |
| `backend/index.ts` | Authoritative engine + handlers: lobby, create/join, move, resign, draw, leaderboard. Publishes `chess.game.<id>`, `chess.lobby`, `chess.leaderboard` events. |
| `frontend/` | Single `index.html` app: lobby ⇄ board, and the leaderboard when mounted in the `leaderboard` rail surface. Vendors `chess.js` in `frontend/vendor/` for UX only. |

The runtime does not install dependencies, so `node_modules/` (containing
`chess.js`) ships with this folder; the frontend copy is vendored separately
because the iframe has no build step.

## Load it into a server

The easiest path is the UnCorded desktop app: Server settings → Plugins →
Add Plugin → Develop → **Install**. Manually:

1. Copy this folder to `<server-data>/plugins/chess/`.
2. Add `"chess"` to `installed_plugins` in the server's `server.json`.
3. Restart the server **through the desktop app** (the runtime reads
   `installed_plugins` only at boot, and a bare `docker restart` degrades
   the tunnel).

For development guidance, see `AGENTS.md`.
