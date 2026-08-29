-- 003_tournaments.sql — concurrency hardening + tournaments + rating deltas.
-- Runs once, after 002. Timestamps are Unix-ms integers by convention.

-- The pre-1.0 move handler had a double-submit race that could record two
-- rows for the same ply. Dedupe anything it left behind, then make the
-- invariant structural. The old non-unique index is superseded.
DELETE FROM moves WHERE rowid NOT IN (
  SELECT MIN(rowid) FROM moves GROUP BY game_id, ply
);
DROP INDEX IF EXISTS idx_moves_game;
CREATE UNIQUE INDEX idx_moves_game_ply ON moves(game_id, ply);

-- Repetition key (FEN fields 1–4: placement, turn, castling, en passant) per
-- move, so threefold repetition is detectable across restarts. Rows written
-- before this migration stay NULL — their games simply can't repetition-draw
-- on pre-existing history, which is the pre-1.0 behavior anyway.
ALTER TABLE moves ADD COLUMN position_key TEXT;
CREATE INDEX idx_moves_position ON moves(game_id, position_key);

-- Ratings applied at finish are recorded on the game so the result screen
-- can show each player's ELO change. NULL = finished unrated (or pre-1.0).
ALTER TABLE games ADD COLUMN white_rating_delta INTEGER;
ALTER TABLE games ADD COLUMN black_rating_delta INTEGER;

-- Tournament games are ordinary games rows pointing at their bracket match.
ALTER TABLE games ADD COLUMN tournament_id TEXT;
ALTER TABLE games ADD COLUMN tournament_match_id TEXT;
CREATE INDEX idx_games_tournament ON games(tournament_id, tournament_match_id)
  WHERE tournament_id IS NOT NULL;

-- Single-elimination brackets. All tournament games are untimed.
CREATE TABLE tournaments (
  id            TEXT PRIMARY KEY,
  created_by    TEXT NOT NULL,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL,    -- registration | in_progress | finished | cancelled
  bracket_size  INTEGER NOT NULL, -- 4 | 8 | 16
  seeding       TEXT NOT NULL,    -- elo | random
  champion_id   TEXT,
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  finished_at   INTEGER,
  updated_at    INTEGER NOT NULL
);

CREATE INDEX idx_tournaments_status ON tournaments(status, updated_at DESC);

CREATE TABLE tournament_entries (
  tournament_id TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  seed          INTEGER,          -- NULL until the bracket is generated
  joined_at     INTEGER NOT NULL,
  PRIMARY KEY (tournament_id, user_id)
);

CREATE INDEX idx_tournament_entries_seed
  ON tournament_entries(tournament_id, seed);

CREATE TABLE tournament_matches (
  id             TEXT PRIMARY KEY,
  tournament_id  TEXT NOT NULL,
  round_no       INTEGER NOT NULL, -- 1-based; final = log2(bracket_size)
  slot_no        INTEGER NOT NULL, -- 0-based within the round
  player1_id     TEXT,
  player2_id     TEXT,
  winner_id      TEXT,
  status         TEXT NOT NULL,    -- waiting | active | finished
  game_id        TEXT,
  replay_count   INTEGER NOT NULL DEFAULT 0, -- draws replay with swapped colors
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (tournament_id, round_no, slot_no)
);

CREATE INDEX idx_tournament_matches_round
  ON tournament_matches(tournament_id, round_no, slot_no);
CREATE UNIQUE INDEX idx_tournament_matches_game
  ON tournament_matches(game_id) WHERE game_id IS NOT NULL;
