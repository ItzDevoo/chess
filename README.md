# Chess

Live chess for your server. Two players play turn-based games that survive
disconnects and restarts; finished games feed a shared ELO leaderboard in the
right sidebar, can be reviewed move by move, and players can compete in
single-elimination tournaments.

An UnCorded plugin. This folder's name (`chess`) is the plugin's slug
and must not change — it is the plugin's identity everywhere.

## Features

- **Live 2-player chess** — the backend (chess.js) validates every move, so
  play is always legal and in-turn. Check, checkmate, stalemate, the 50-move
  rule, threefold repetition (tracked per-move in SQLite, so it survives
  restarts) and insufficient-material draws are all detected.
- **Resume anywhere** — full game state lives in SQLite, so closing the panel
  (or a server restart) never loses a game. In-progress games are listed in
  the lobby, ready to continue.
- **Race-proof state** — every transition (join, move, resign, draw, finish)
  is a conditional claim; concurrent clicks can't evict a joiner, double-apply
  ELO, or fork a move history.
- **Optimistic board** — your move renders instantly and reconciles with the
  server; every piece that changed squares animates (castling rook and
  captures included).
- **Replay & review** — step through any game (including finished ones from
  the lobby's Recent list) with the replay bar, ← / → keys, or by clicking a
  move in the move list.
- **Spectate** — live games between other players are listed under "Live now"
  in the lobby; open one to watch it update move by move. Spectators get the
  board and the move list, never the controls: every mutating handler refuses
  a non-player, so watching cannot touch the game.
- **Flip the board** — the board defaults to your own seat (White for a
  spectator); "Flip board" turns it round, which is what you want when
  reviewing someone else's game from the other side.
- **Copy PGN** — export any game, finished or in progress, as standard PGN
  with full tag pairs, to analyse it in an engine or paste it elsewhere.
- **Tournaments** — player-created 4/8/16 brackets, ELO or random seeding,
  untimed games, draw → replay with swapped colors, byes propagate, and the
  organizer can award a forfeit so an absent player can't stall a bracket.
- **Server-wide leaderboard** — ELO (K=32, start 1200) with W/L/D records and
  presence dots, opened into the right sidebar rail. Games under 2 plies
  finish unrated, so instant-resign rating pumps don't work.
- **Notifications** — offline players get pushes for "your move", challenge
  accepted, game result, draw offers, tournament match ready, and champion.

## How it fits together

| Piece | Role |
| --- | --- |
| `migrations/002_chess.sql` | `games`, `moves`, `stats` tables. |
| `migrations/003_tournaments.sql` | Concurrency hardening (unique plies), repetition keys, rating deltas, tournament tables. |
| `backend/index.ts` | Authoritative engine + handlers: lobby, create/join, move, resign, draws, leaderboard, `tournament.*`. Publishes `chess.game.<id>`, `chess.lobby`, `chess.leaderboard`, `chess.tournaments`. |
| `frontend/` | Single `index.html` app: lobby ⇄ board ⇄ tournaments, plus the leaderboard when mounted in the `leaderboard` rail surface. Vendors `chess.js` in `frontend/vendor/` for UX only. |

The runtime does not install dependencies, so `node_modules/` (containing
`chess.js`) ships with this folder; the frontend copy is vendored separately
because the iframe has no build step. Keep the two copies on the same version.

## Load it into a server

The easiest path is the UnCorded desktop app: Server settings → Plugins →
Add Plugin → Develop → **Install into this server**. The app validates and
packages the plugin, preserves its data on reinstalls, and restarts the server.

When publishing a new release, bump `manifest.json`'s version and every matching
`?v=` token in `frontend/`. Those tokens keep upgrades reliable on older
runtimes that cached frontend assets by URL.

For a manual development install:

1. Copy this folder to `<server-data>/plugins/chess/`.
2. Add `"chess"` to `installed_plugins` in the server's `server.json`.
3. Restart the server **through the desktop app** so its native host and tunnel
   lifecycle stay coordinated.

For development guidance, see `AGENTS.md`.
