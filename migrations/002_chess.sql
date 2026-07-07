-- 002_chess.sql — replaces the starter "visits" feature with the chess schema.
-- Runs once, after 001. Timestamps are Unix-ms integers by convention.

-- The scaffold's demo table is no longer used.
DROP TABLE IF EXISTS visits;

-- One row per chess game. `fen` is the authoritative position; the backend
-- validates every move against it so a game survives disconnects and restarts
-- (that is how "keep your place on leave" works — state lives here, not in RAM).
CREATE TABLE games (
  id             TEXT PRIMARY KEY,
  white_id       TEXT,                       -- one seat is null while a challenge is open
  black_id       TEXT,                       -- the empty seat is the one a joiner fills
  status         TEXT NOT NULL,              -- open | active | finished | aborted
  result         TEXT,                       -- white | black | draw | null (in play)
  result_reason  TEXT,                       -- checkmate | resignation | stalemate | ...
  winner_id      TEXT,
  fen            TEXT NOT NULL,
  turn           TEXT NOT NULL,              -- 'w' | 'b'
  in_check       INTEGER NOT NULL DEFAULT 0, -- 1 when side-to-move is in check
  last_from      TEXT,                       -- last move origin square (for highlight)
  last_to        TEXT,
  draw_offer_by  TEXT,                       -- user id who has an open draw offer
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

CREATE INDEX idx_games_status  ON games(status, updated_at DESC);
CREATE INDEX idx_games_white   ON games(white_id);
CREATE INDEX idx_games_black   ON games(black_id);

-- Full move history, so a resumed game can render its move list and so games
-- can be reviewed later.
CREATE TABLE moves (
  id         TEXT PRIMARY KEY,
  game_id    TEXT NOT NULL,
  ply        INTEGER NOT NULL,               -- 1-based half-move number
  color      TEXT NOT NULL,                  -- 'w' | 'b'
  san        TEXT NOT NULL,                  -- e.g. "Nf3", "O-O", "exd8=Q#"
  uci        TEXT NOT NULL,                  -- e.g. "g1f3"
  mover_id   TEXT NOT NULL,
  fen_after  TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_moves_game ON moves(game_id, ply);

-- Server-wide leaderboard. One row per player who has finished at least one
-- game. Rating is ELO (starts at 1200).
CREATE TABLE stats (
  user_id    TEXT PRIMARY KEY,
  rating     INTEGER NOT NULL DEFAULT 1200,
  wins       INTEGER NOT NULL DEFAULT 0,
  losses     INTEGER NOT NULL DEFAULT 0,
  draws      INTEGER NOT NULL DEFAULT 0,
  games      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_stats_rating ON stats(rating DESC);
