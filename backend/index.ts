// Backend entry — runs as a Bun subprocess inside the server container.
//
// Authoritative chess engine. Every move is validated here with chess.js from
// the position stored in the database, so clients can never make an illegal or
// out-of-turn move, and a game survives disconnects/restarts because its whole
// state lives in SQLite (that is what lets players resume where they left off).
//
// Concurrency model: every state transition is a CONDITIONAL UPDATE (claim)
// whose WHERE clause names the state being left. The winner of a race gets
// changes === 1 and performs the follow-up bookkeeping; everyone else gets 0
// and backs off. Bookkeeping after a claim runs in a single db.batch so it
// lands atomically.
//
// Handlers are registered SYNCHRONOUSLY at module top level; async setup only
// after that. See AGENTS.md for the full SDK reference.
import { createPlugin } from "@uncorded/plugin-sdk";
import { Chess } from "chess.js";

const plugin = createPlugin();

const START_FEN =
  "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

/** Repetition key: piece placement, side to move, castling rights, ep square.
 *  Move counters are deliberately excluded (FIDE position identity). */
function positionKey(fen: string): string {
  return fen.split(" ").slice(0, 4).join(" ");
}

const START_KEY = positionKey(START_FEN);

/** Games shorter than this many plies finish unrated (kills join+instant-resign
 *  rating pumps and accidental-challenge losses). */
const MIN_RATED_PLIES = 2;

/** Open challenges one user may have at once. */
const MAX_OPEN_CHALLENGES = 3;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type GameStatus = "open" | "active" | "finished" | "aborted";
type Result = "white" | "black" | "draw" | null;

interface GameRow {
  id: string;
  white_id: string | null;
  black_id: string | null;
  status: GameStatus;
  result: Result;
  result_reason: string | null;
  winner_id: string | null;
  fen: string;
  turn: "w" | "b";
  in_check: number;
  last_from: string | null;
  last_to: string | null;
  draw_offer_by: string | null;
  created_at: number;
  updated_at: number;
  tournament_id: string | null;
  tournament_match_id: string | null;
  white_rating_delta: number | null;
  black_rating_delta: number | null;
}

interface MoveRow {
  id: string;
  game_id: string;
  ply: number;
  color: "w" | "b";
  san: string;
  uci: string;
  mover_id: string;
  fen_after: string;
  position_key: string | null;
  created_at: number;
}

interface StatsRow {
  user_id: string;
  rating: number;
  wins: number;
  losses: number;
  draws: number;
  games: number;
  updated_at: number;
}

interface Person {
  id: string;
  name: string;
  avatarUrl: string | null;
  isOnline: boolean;
}

type TournamentStatus = "registration" | "in_progress" | "finished" | "cancelled";

interface TournamentRow {
  id: string;
  created_by: string;
  name: string;
  status: TournamentStatus;
  bracket_size: number;
  seeding: "elo" | "random";
  champion_id: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  updated_at: number;
}

interface TournamentMatchRow {
  id: string;
  tournament_id: string;
  round_no: number;
  slot_no: number;
  player1_id: string | null;
  player2_id: string | null;
  winner_id: string | null;
  status: "waiting" | "active" | "finished";
  game_id: string | null;
  replay_count: number;
  created_at: number;
  updated_at: number;
}

// ---------------------------------------------------------------------------
// Small param helpers
// ---------------------------------------------------------------------------

function asRecord(params: unknown): Record<string, unknown> {
  return (params ?? {}) as Record<string, unknown>;
}

function reqString(p: Record<string, unknown>, key: string): string {
  const v = String(p[key] ?? "").trim();
  if (!v) throw new Error("Missing required field.");
  return v;
}

// ---------------------------------------------------------------------------
// User resolution (core cache is always available, no capability required)
// ---------------------------------------------------------------------------

async function resolveUsers(ids: Array<string | null>): Promise<Map<string, Person>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  const map = new Map<string, Person>();
  if (unique.length === 0) return map;
  try {
    const users = (await plugin.core.getUsers(unique)) as Array<
      Record<string, unknown>
    >;
    for (const u of users) {
      const id = String(u["id"]);
      map.set(id, {
        id,
        name: String(
          u["display_name"] ?? u["displayName"] ?? u["name"] ?? "Player",
        ),
        avatarUrl: (u["avatar_url"] ?? u["avatarUrl"] ?? null) as string | null,
        isOnline: Boolean(u["is_online"] ?? u["isOnline"] ?? false),
      });
    }
  } catch {
    // Fall through — unresolved ids get a placeholder below.
  }
  for (const id of unique) {
    if (!map.has(id)) map.set(id, { id, name: "Player", avatarUrl: null, isOnline: false });
  }
  return map;
}

function person(map: Map<string, Person>, id: string | null): Person | null {
  if (!id) return null;
  return map.get(id) ?? { id, name: "Player", avatarUrl: null, isOnline: false };
}

async function isOnline(userId: string): Promise<boolean> {
  try {
    const u = (await plugin.core.getUser(userId)) as Record<string, unknown> | null;
    return Boolean(u?.["is_online"] ?? u?.["isOnline"] ?? false);
  } catch {
    return false; // unknown → treat as offline so the notification still goes out
  }
}

// ---------------------------------------------------------------------------
// Serialization helpers
// ---------------------------------------------------------------------------

function gameSummary(g: GameRow, people: Map<string, Person>) {
  return {
    id: g.id,
    status: g.status,
    result: g.result,
    resultReason: g.result_reason,
    winnerId: g.winner_id,
    fen: g.fen,
    turn: g.turn,
    inCheck: g.in_check === 1,
    lastFrom: g.last_from,
    lastTo: g.last_to,
    drawOfferBy: g.draw_offer_by,
    tournamentId: g.tournament_id ?? null,
    tournamentMatchId: g.tournament_match_id ?? null,
    whiteRatingDelta: g.white_rating_delta ?? null,
    blackRatingDelta: g.black_rating_delta ?? null,
    white: person(people, g.white_id),
    black: person(people, g.black_id),
    createdAt: g.created_at,
    updatedAt: g.updated_at,
  };
}

/** Adds the requesting user's perspective (color / whose turn) to a summary. */
function withViewer(summary: ReturnType<typeof gameSummary>, userId: string) {
  const myColor =
    summary.white?.id === userId
      ? "w"
      : summary.black?.id === userId
        ? "b"
        : null;
  return {
    ...summary,
    myColor,
    isPlayer: myColor !== null,
    myTurn:
      myColor !== null && summary.status === "active" && summary.turn === myColor,
    myRatingDelta:
      myColor === "w"
        ? summary.whiteRatingDelta
        : myColor === "b"
          ? summary.blackRatingDelta
          : null,
  };
}

async function loadGame(id: string): Promise<GameRow | null> {
  const rows = await plugin.db.query<GameRow>(
    "SELECT * FROM games WHERE id = ?",
    [id],
  );
  return rows[0] ?? null;
}

async function plyCount(gameId: string): Promise<number> {
  const rows = await plugin.db.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM moves WHERE game_id = ?",
    [gameId],
  );
  return rows[0]?.n ?? 0;
}

/** Times the given repetition key has occurred in this game, including the
 *  initial position (which is never stored in `moves`). */
async function repetitionCount(gameId: string, key: string): Promise<number> {
  const rows = await plugin.db.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM moves WHERE game_id = ? AND position_key = ?",
    [gameId, key],
  );
  return (rows[0]?.n ?? 0) + (key === START_KEY ? 1 : 0);
}

// ---------------------------------------------------------------------------
// ELO
// ---------------------------------------------------------------------------

const K = 32;

function expectedScore(a: number, b: number): number {
  return 1 / (1 + Math.pow(10, (b - a) / 400));
}

async function loadStats(id: string): Promise<StatsRow> {
  const rows = await plugin.db.query<StatsRow>(
    "SELECT * FROM stats WHERE user_id = ?",
    [id],
  );
  return (
    rows[0] ?? {
      user_id: id,
      rating: 1200,
      wins: 0,
      losses: 0,
      draws: 0,
      games: 0,
      updated_at: 0,
    }
  );
}

// Delta-based upsert: W/L/D/games increment in SQL so two games finishing at
// once for the same player can't overwrite each other's counts.
const STATS_DELTA = `INSERT INTO stats (user_id, rating, wins, losses, draws, games, updated_at)
   VALUES (?, 1200 + ?, ?, ?, ?, 1, ?)
   ON CONFLICT(user_id) DO UPDATE SET
     rating = rating + ?,
     wins = wins + excluded.wins,
     losses = losses + excluded.losses,
     draws = draws + excluded.draws,
     games = games + 1,
     updated_at = excluded.updated_at`;

function statsStatement(
  userId: string,
  ratingDelta: number,
  result: "win" | "loss" | "draw",
  now: number,
): { sql: string; params: unknown[] } {
  return {
    sql: STATS_DELTA,
    params: [
      userId,
      ratingDelta,
      result === "win" ? 1 : 0,
      result === "loss" ? 1 : 0,
      result === "draw" ? 1 : 0,
      now,
      ratingDelta,
    ],
  };
}

// ---------------------------------------------------------------------------
// Publishing + notifications
// ---------------------------------------------------------------------------

async function publishGame(g: GameRow): Promise<void> {
  const people = await resolveUsers([g.white_id, g.black_id]);
  plugin.events.publish(`chess.game.${g.id}`, gameSummary(g, people));
}

function publishLobby(): void {
  // Lightweight nudge — clients refetch the lobby on their own perspective.
  plugin.events.publish("chess.lobby", { at: Date.now() });
}

function publishLeaderboard(): void {
  plugin.events.publish("chess.leaderboard", { at: Date.now() });
}

function publishTournaments(tournamentId?: string): void {
  plugin.events.publish("chess.tournaments", { tournamentId, at: Date.now() });
}

/** Push notification, never fatal — a failed push must not block a move. */
async function notify(
  targets: string[],
  opts: { title: string; body?: string; tag: string; gameId?: string; tournamentId?: string },
): Promise<void> {
  if (targets.length === 0) return;
  const context: Record<string, string> = {};
  if (opts.gameId) context["gameId"] = opts.gameId;
  if (opts.tournamentId) context["tournamentId"] = opts.tournamentId;
  try {
    await plugin.notifications.send({
      targets,
      kind: "info",
      title: opts.title.slice(0, 200),
      body: opts.body?.slice(0, 1000),
      tag: opts.tag.slice(0, 64),
      deepLink: { panel: "chess", context },
    });
  } catch (err) {
    console.error("chess: notification failed:", err);
  }
}

/** Skip the push when the target is online — they see the change live. */
async function notifyIfOffline(
  target: string,
  opts: Parameters<typeof notify>[1],
): Promise<void> {
  if (await isOnline(target)) return;
  await notify([target], opts);
}

// ---------------------------------------------------------------------------
// Finishing games (single shared path)
// ---------------------------------------------------------------------------

/**
 * Shared finish path. Claims the active→finished transition atomically; only
 * the claim winner applies ELO, publishes, advances tournaments, notifies.
 * Returns null when the game was already finished elsewhere (a concurrent
 * resign/accept/move) — callers treat that as "someone else did it".
 */
async function finishGame(
  g: GameRow,
  result: Exclude<Result, null>,
  reason: string,
  actorId?: string,
): Promise<GameRow | null> {
  const now = Date.now();
  const winnerId =
    result === "white" ? g.white_id : result === "black" ? g.black_id : null;

  const plies = await plyCount(g.id);
  const rated = !!g.white_id && !!g.black_id && plies >= MIN_RATED_PLIES;

  let whiteDelta: number | null = null;
  let blackDelta: number | null = null;
  let w: StatsRow | null = null;
  let b: StatsRow | null = null;
  if (rated && g.white_id && g.black_id) {
    w = await loadStats(g.white_id);
    b = await loadStats(g.black_id);
    const scoreW = result === "white" ? 1 : result === "draw" ? 0.5 : 0;
    whiteDelta = Math.round(K * (scoreW - expectedScore(w.rating, b.rating)));
    blackDelta = Math.round(K * (1 - scoreW - expectedScore(b.rating, w.rating)));
  }

  const claim = await plugin.db.run(
    `UPDATE games SET status = 'finished', result = ?, result_reason = ?, winner_id = ?,
        draw_offer_by = NULL, white_rating_delta = ?, black_rating_delta = ?, updated_at = ?
      WHERE id = ? AND status = 'active'`,
    [result, reason, winnerId, whiteDelta, blackDelta, now, g.id],
  );
  if (claim.changes === 0) return null; // already finished elsewhere

  g.status = "finished";
  g.result = result;
  g.result_reason = reason;
  g.winner_id = winnerId;
  g.draw_offer_by = null;
  g.white_rating_delta = whiteDelta;
  g.black_rating_delta = blackDelta;
  g.updated_at = now;

  if (rated && g.white_id && g.black_id && whiteDelta !== null && blackDelta !== null) {
    const wRes = result === "white" ? "win" : result === "black" ? "loss" : "draw";
    const bRes = result === "black" ? "win" : result === "white" ? "loss" : "draw";
    await plugin.db.batch([
      statsStatement(g.white_id, whiteDelta, wRes, now),
      statsStatement(g.black_id, blackDelta, bRes, now),
    ]);
  }

  await publishGame(g);
  publishLobby();
  if (rated) publishLeaderboard();

  if (g.tournament_match_id) await tournamentGameFinished(g);

  // Tell rated players who didn't cause the finish and may not be looking.
  if (rated && g.white_id && g.black_id) {
    const people = await resolveUsers([g.white_id, g.black_id]);
    for (const pid of [g.white_id, g.black_id]) {
      if (pid === actorId) continue;
      const opp = person(people, pid === g.white_id ? g.black_id : g.white_id);
      const verdict =
        result === "draw" ? "You drew" : g.winner_id === pid ? "You won" : "You lost";
      await notifyIfOffline(pid, {
        title: `${verdict} vs ${opp?.name ?? "Player"}`,
        body: `By ${reason}.`,
        tag: `chess-end-${g.id}`,
        gameId: g.id,
      });
    }
  }
  return g;
}

/**
 * Lazy self-heal: if an active game's stored position is already terminal
 * (e.g. a crash landed between the move write and the finish write), finish
 * it now. Called from getGame so a wedged game repairs on next open.
 */
async function healIfTerminal(g: GameRow): Promise<GameRow> {
  if (g.status !== "active") return g;
  const chess = new Chess(g.fen);
  let result: Exclude<Result, null> | null = null;
  let reason = "";
  if (chess.isGameOver()) {
    if (chess.isCheckmate()) {
      // Side to move is mated — the other side won.
      result = g.turn === "w" ? "black" : "white";
      reason = "checkmate";
    } else if (chess.isStalemate()) {
      result = "draw";
      reason = "stalemate";
    } else if (chess.isInsufficientMaterial()) {
      result = "draw";
      reason = "insufficient material";
    } else {
      result = "draw";
      reason = "fifty-move rule";
    }
  } else if ((await repetitionCount(g.id, positionKey(g.fen))) >= 3) {
    result = "draw";
    reason = "threefold repetition";
  }
  if (!result) return g;
  const done = await finishGame(g, result, reason);
  return done ?? (await loadGame(g.id)) ?? g;
}

// ---------------------------------------------------------------------------
// Handlers (registered synchronously)
// ---------------------------------------------------------------------------

// Sidebar contribution — the single "Chess" entry that opens the main panel.
plugin.handle("sidebar.items", async () => ({
  items: [
    {
      id: "chess",
      label: "Chess",
      icon: "Crown",
      panelType: "plugin" as const,
      slug: "chess", // must equal manifest "name"
      section: "Chess",
    },
  ],
}));

// Lobby: the caller's in-progress games, open challenges, recent results.
plugin.handle("getLobby", async (_params, user) => {
  const mine = await plugin.db.query<GameRow>(
    `SELECT * FROM games
       WHERE (white_id = ? OR black_id = ?)
         AND status IN ('open','active')
       ORDER BY updated_at DESC
       LIMIT 100`,
    [user.id, user.id],
  );
  const open = await plugin.db.query<GameRow>(
    `SELECT * FROM games
       WHERE status = 'open'
         AND COALESCE(white_id, '') <> ?
         AND COALESCE(black_id, '') <> ?
       ORDER BY created_at DESC
       LIMIT 100`,
    [user.id, user.id],
  );
  // Live games between OTHER people — the spectator list.
  //
  // Everything needed to watch one already existed: `getGame` is not player-gated,
  // `withViewer` reports isPlayer:false, every mutating handler refuses a non-player,
  // and the per-game event topic is not player-scoped so updates arrive live. The only
  // thing missing was a way to FIND a game you are not in.
  const live = await plugin.db.query<GameRow>(
    `SELECT * FROM games
       WHERE status = 'active'
         AND COALESCE(white_id, '') <> ?
         AND COALESCE(black_id, '') <> ?
       ORDER BY updated_at DESC
       LIMIT 20`,
    [user.id, user.id],
  );
  const recent = await plugin.db.query<GameRow>(
    `SELECT * FROM games
       WHERE (white_id = ? OR black_id = ?)
         AND status = 'finished'
       ORDER BY updated_at DESC
       LIMIT 8`,
    [user.id, user.id],
  );

  const ids: Array<string | null> = [];
  for (const g of [...mine, ...open, ...live, ...recent]) {
    ids.push(g.white_id, g.black_id);
  }
  const people = await resolveUsers(ids);

  return {
    me: { id: user.id, name: user.displayName, avatarUrl: user.avatarUrl },
    myGames: mine.map((g) => withViewer(gameSummary(g, people), user.id)),
    openGames: open.map((g) => withViewer(gameSummary(g, people), user.id)),
    liveGames: live.map((g) => withViewer(gameSummary(g, people), user.id)),
    recentGames: recent.map((g) => withViewer(gameSummary(g, people), user.id)),
  };
});

// Full state for one game: position, move list, players, viewer perspective.
// Move rows carry fen_after so the client can replay/review locally.
plugin.handle("getGame", async (params, user) => {
  const id = reqString(asRecord(params), "gameId");
  let g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  g = await healIfTerminal(g);

  const moves = await plugin.db.query<MoveRow>(
    "SELECT ply, color, san, uci, fen_after FROM moves WHERE game_id = ? ORDER BY ply ASC",
    [id],
  );
  const people = await resolveUsers([g.white_id, g.black_id]);
  return {
    game: withViewer(gameSummary(g, people), user.id),
    moves: moves.map((m) => ({
      ply: m.ply,
      color: m.color,
      san: m.san,
      uci: m.uci,
      fenAfter: m.fen_after,
    })),
  };
});

// Create a new game as an open challenge. color: white | black | random.
plugin.handle("createGame", async (params, user) => {
  const p = asRecord(params);
  let color = String(p["color"] ?? "random");
  if (color === "random") color = Math.random() < 0.5 ? "white" : "black";
  if (color !== "white" && color !== "black") color = "white";

  const now = Date.now();
  const g: GameRow = {
    id: crypto.randomUUID(),
    white_id: color === "white" ? user.id : null,
    black_id: color === "black" ? user.id : null,
    status: "open",
    result: null,
    result_reason: null,
    winner_id: null,
    fen: START_FEN,
    turn: "w",
    in_check: 0,
    last_from: null,
    last_to: null,
    draw_offer_by: null,
    created_at: now,
    updated_at: now,
    tournament_id: null,
    tournament_match_id: null,
    white_rating_delta: null,
    black_rating_delta: null,
  };

  // Conditional insert: the open-challenge cap is enforced in the same
  // statement so concurrent creates can't slip past it.
  const res = await plugin.db.run(
    `INSERT INTO games
       (id, white_id, black_id, status, result, result_reason, winner_id,
        fen, turn, in_check, last_from, last_to, draw_offer_by,
        created_at, updated_at, tournament_id, tournament_match_id,
        white_rating_delta, black_rating_delta)
     SELECT ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL, NULL, NULL, NULL
     WHERE (SELECT COUNT(*) FROM games
              WHERE status = 'open' AND (white_id = ? OR black_id = ?)) < ?`,
    [
      g.id, g.white_id, g.black_id, g.status, g.fen, g.turn, g.in_check,
      g.created_at, g.updated_at, user.id, user.id, MAX_OPEN_CHALLENGES,
    ],
  );
  if (res.changes === 0) {
    throw new Error(
      `You already have ${MAX_OPEN_CHALLENGES} open challenges. Cancel one first.`,
    );
  }

  publishLobby();
  const people = await resolveUsers([user.id]);
  return withViewer(gameSummary(g, people), user.id);
});

// Join an open challenge, filling the empty color and starting the game.
plugin.handle("joinGame", async (params, user) => {
  const id = reqString(asRecord(params), "gameId");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "open") throw new Error("This game is no longer open.");
  if (g.white_id === user.id || g.black_id === user.id) {
    throw new Error("You already created this game.");
  }

  const now = Date.now();
  // Claim exactly the empty seat. If another joiner (or an abort) got there
  // first the WHERE clause fails and nobody is silently evicted.
  const seat = !g.white_id ? "white_id" : "black_id";
  const claim = await plugin.db.run(
    `UPDATE games SET ${seat} = ?, status = 'active', updated_at = ?
      WHERE id = ? AND status = 'open' AND ${seat} IS NULL`,
    [user.id, now, id],
  );
  if (claim.changes === 0) throw new Error("This game is no longer open.");

  const joined = await loadGame(id);
  if (!joined) throw new Error("Game not found.");

  await publishGame(joined);
  publishLobby();

  // Let an offline creator know their challenge was picked up.
  const creatorId = joined.white_id === user.id ? joined.black_id : joined.white_id;
  if (creatorId) {
    await notifyIfOffline(creatorId, {
      title: `${user.displayName} accepted your challenge`,
      body: "Your game has started.",
      tag: `chess-join-${joined.id}`,
      gameId: joined.id,
    });
  }

  const people = await resolveUsers([joined.white_id, joined.black_id]);
  return withViewer(gameSummary(joined, people), user.id);
});

// Cancel an open challenge you created (before anyone joins).
plugin.handle("abortGame", async (params, user) => {
  const id = reqString(asRecord(params), "gameId");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.white_id !== user.id && g.black_id !== user.id) {
    throw new Error("This is not your game.");
  }
  const claim = await plugin.db.run(
    "UPDATE games SET status = 'aborted', updated_at = ? WHERE id = ? AND status = 'open'",
    [Date.now(), id],
  );
  if (claim.changes === 0) {
    throw new Error("Only open challenges can be cancelled.");
  }
  publishLobby();
  return { ok: true };
});

// The core move handler. Validates turn + legality against the stored FEN.
plugin.handle("makeMove", async (params, user) => {
  const p = asRecord(params);
  const id = reqString(p, "gameId");
  const from = String(p["from"] ?? "");
  const to = String(p["to"] ?? "");
  const promotion = p["promotion"] ? String(p["promotion"]) : undefined;

  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "active") throw new Error("This game is not in progress.");

  const myColor =
    g.white_id === user.id ? "w" : g.black_id === user.id ? "b" : null;
  if (!myColor) throw new Error("You are not a player in this game.");
  if (g.turn !== myColor) throw new Error("It is not your turn.");

  const oldFen = g.fen;
  const chess = new Chess(oldFen);
  let move;
  try {
    move = chess.move({ from, to, promotion });
  } catch {
    throw new Error("Illegal move.");
  }
  if (!move) throw new Error("Illegal move.");

  const now = Date.now();
  const newFen = chess.fen();
  const posKey = positionKey(newFen);
  const ply = (await plyCount(id)) + 1;

  // Claim this ply: the update only applies if the game is still on the
  // position we validated against. A double-submit (or a concurrent finish)
  // gets changes === 0 and backs off — no duplicate plies, no forked history.
  const claim = await plugin.db.run(
    `UPDATE games SET fen = ?, turn = ?, in_check = ?, last_from = ?, last_to = ?,
        draw_offer_by = NULL, updated_at = ?
      WHERE id = ? AND status = 'active' AND fen = ?`,
    [
      newFen, chess.turn(), chess.inCheck() ? 1 : 0, move.from, move.to,
      now, id, oldFen,
    ],
  );
  if (claim.changes === 0) throw new Error("STALE_MOVE");

  await plugin.db.run(
    `INSERT INTO moves
       (id, game_id, ply, color, san, uci, mover_id, fen_after, position_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      crypto.randomUUID(), id, ply, myColor, move.san,
      move.from + move.to + (move.promotion ?? ""),
      user.id, newFen, posKey, now,
    ],
  );

  g.fen = newFen;
  g.turn = chess.turn();
  g.in_check = chess.inCheck() ? 1 : 0;
  g.last_from = move.from;
  g.last_to = move.to;
  g.draw_offer_by = null; // any move withdraws an outstanding draw offer
  g.updated_at = now;

  if (chess.isGameOver()) {
    if (chess.isCheckmate()) {
      // The side that just moved delivered mate.
      await finishGame(g, myColor === "w" ? "white" : "black", "checkmate", user.id);
    } else if (chess.isStalemate()) {
      await finishGame(g, "draw", "stalemate", user.id);
    } else if (chess.isInsufficientMaterial()) {
      await finishGame(g, "draw", "insufficient material", user.id);
    } else {
      await finishGame(g, "draw", "fifty-move rule", user.id);
    }
  } else if ((await repetitionCount(id, posKey)) >= 3) {
    // Real threefold detection: repetition keys are stored per move, so the
    // count survives restarts (a fresh Chess(fen) instance has no history).
    await finishGame(g, "draw", "threefold repetition", user.id);
  } else {
    await publishGame(g);
    publishLobby();
    const oppId = myColor === "w" ? g.black_id : g.white_id;
    if (oppId) {
      await notifyIfOffline(oppId, {
        title: `Your move vs ${user.displayName}`,
        body: `${move.san} played.`,
        tag: `chess-turn-${g.id}`,
        gameId: g.id,
      });
    }
  }

  const people = await resolveUsers([g.white_id, g.black_id]);
  return {
    game: withViewer(gameSummary(g, people), user.id),
    san: move.san,
    ply,
  };
});

// Resign the game — the opponent wins. (Under 2 plies it finishes unrated.)
plugin.handle("resignGame", async (params, user) => {
  const id = reqString(asRecord(params), "gameId");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "active") throw new Error("This game is not in progress.");
  const myColor =
    g.white_id === user.id ? "w" : g.black_id === user.id ? "b" : null;
  if (!myColor) throw new Error("You are not a player in this game.");

  const done = await finishGame(g, myColor === "w" ? "black" : "white", "resignation", user.id);
  if (!done) throw new Error("This game has already ended.");
  return { ok: true };
});

// Offer a draw to the opponent. If the opponent already has a live offer,
// both players want a draw — finish by agreement.
plugin.handle("offerDraw", async (params, user) => {
  const id = reqString(asRecord(params), "gameId");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "active") throw new Error("This game is not in progress.");
  const isPlayer = g.white_id === user.id || g.black_id === user.id;
  if (!isPlayer) throw new Error("You are not a player in this game.");

  if (g.draw_offer_by && g.draw_offer_by !== user.id) {
    const done = await finishGame(g, "draw", "agreement", user.id);
    if (!done) throw new Error("This game has already ended.");
    return { drawn: true };
  }

  const claim = await plugin.db.run(
    `UPDATE games SET draw_offer_by = ?, updated_at = ?
      WHERE id = ? AND status = 'active' AND draw_offer_by IS NULL`,
    [user.id, Date.now(), id],
  );
  if (claim.changes === 0) {
    // Either we already have a live offer (idempotent) or the opponent
    // offered in the meantime — surface the current state to the client.
    const fresh = await loadGame(id);
    if (fresh?.draw_offer_by && fresh.draw_offer_by !== user.id) {
      throw new Error("Your opponent just offered a draw — accept it instead.");
    }
    return { offered: true };
  }
  g.draw_offer_by = user.id;
  await publishGame(g);

  const oppId = g.white_id === user.id ? g.black_id : g.white_id;
  if (oppId) {
    await notifyIfOffline(oppId, {
      title: `${user.displayName} offers a draw`,
      body: "Accept or decline from the board.",
      tag: `chess-draw-${g.id}`,
      gameId: g.id,
    });
  }
  return { offered: true };
});

// Accept the opponent's pending draw offer — explicit, so a withdrawn offer
// can never silently turn an "accept" into a fresh counter-offer.
plugin.handle("acceptDraw", async (params, user) => {
  const id = reqString(asRecord(params), "gameId");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "active") throw new Error("This game is not in progress.");
  const isPlayer = g.white_id === user.id || g.black_id === user.id;
  if (!isPlayer) throw new Error("You are not a player in this game.");
  if (!g.draw_offer_by || g.draw_offer_by === user.id) {
    throw new Error("The draw offer is no longer available.");
  }
  const done = await finishGame(g, "draw", "agreement", user.id);
  if (!done) throw new Error("This game has already ended.");
  return { drawn: true };
});

// Decline the opponent's offer, or withdraw your own.
plugin.handle("declineDraw", async (params, user) => {
  const id = reqString(asRecord(params), "gameId");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "active") return { ok: true };
  const isPlayer = g.white_id === user.id || g.black_id === user.id;
  if (!isPlayer) throw new Error("You are not a player in this game.");

  const res = await plugin.db.run(
    `UPDATE games SET draw_offer_by = NULL, updated_at = ?
      WHERE id = ? AND status = 'active' AND draw_offer_by IS NOT NULL`,
    [Date.now(), id],
  );
  if (res.changes > 0) {
    g.draw_offer_by = null;
    await publishGame(g);
  }
  return { ok: true };
});

// Server-wide leaderboard, highest ELO first.
plugin.handle("getLeaderboard", async (_params, user) => {
  const rows = await plugin.db.query<StatsRow>(
    `SELECT * FROM stats WHERE games > 0
       ORDER BY rating DESC, wins DESC, games DESC LIMIT 100`,
  );
  const people = await resolveUsers(rows.map((r) => r.user_id));
  return {
    meId: user.id,
    entries: rows.map((r, i) => {
      const pr = person(people, r.user_id)!;
      return {
        rank: i + 1,
        userId: r.user_id,
        name: pr.name,
        avatarUrl: pr.avatarUrl,
        isOnline: pr.isOnline,
        rating: r.rating,
        wins: r.wins,
        losses: r.losses,
        draws: r.draws,
        games: r.games,
        isMe: r.user_id === user.id,
      };
    }),
  };
});

// ---------------------------------------------------------------------------
// Tournaments — user-created single-elimination brackets (untimed games)
// ---------------------------------------------------------------------------

async function loadTournament(id: string): Promise<TournamentRow | null> {
  const rows = await plugin.db.query<TournamentRow>(
    "SELECT * FROM tournaments WHERE id = ?",
    [id],
  );
  return rows[0] ?? null;
}

async function loadTournamentMatch(id: string): Promise<TournamentMatchRow | null> {
  const rows = await plugin.db.query<TournamentMatchRow>(
    "SELECT * FROM tournament_matches WHERE id = ?",
    [id],
  );
  return rows[0] ?? null;
}

/** Standard bracket fold (1v8, 4v5, ...) so top seeds meet as late as possible. */
function seedPositions(size: number): number[] {
  let positions = [1, 2];
  while (positions.length < size) {
    const sum = positions.length * 2 + 1;
    positions = positions.flatMap((seed) => [seed, sum - seed]);
  }
  return positions;
}

/**
 * Creates the game for a ready match. The match claim and the game insert run
 * in one transaction, and the insert is conditional on the claim having
 * applied (WHERE EXISTS on our own game_id) — so a lost race inserts nothing
 * and can never orphan a live game.
 */
async function createTournamentGame(
  match: TournamentMatchRow,
  tournament: TournamentRow,
): Promise<GameRow | null> {
  if (!match.player1_id || !match.player2_id || match.status !== "waiting") return null;
  const now = Date.now();
  // Alternate colors across rounds and replays so the same pairing swaps.
  const swap = (match.round_no + match.slot_no + match.replay_count) % 2 === 1;
  const whiteId = swap ? match.player2_id : match.player1_id;
  const blackId = swap ? match.player1_id : match.player2_id;
  const gameId = crypto.randomUUID();

  const results = await plugin.db.batch([
    {
      sql: `UPDATE tournament_matches SET status = 'active', game_id = ?, updated_at = ?
             WHERE id = ? AND status = 'waiting'`,
      params: [gameId, now, match.id],
    },
    {
      sql: `INSERT INTO games
        (id, white_id, black_id, status, result, result_reason, winner_id,
         fen, turn, in_check, last_from, last_to, draw_offer_by,
         created_at, updated_at, tournament_id, tournament_match_id,
         white_rating_delta, black_rating_delta)
        SELECT ?, ?, ?, 'active', NULL, NULL, NULL, ?, 'w', 0, NULL, NULL, NULL,
               ?, ?, ?, ?, NULL, NULL
        WHERE EXISTS (SELECT 1 FROM tournament_matches WHERE id = ? AND game_id = ?)`,
      params: [
        gameId, whiteId, blackId, START_FEN, now, now,
        tournament.id, match.id, match.id, gameId,
      ],
    },
  ]);
  if ((results[0]?.changes ?? 0) === 0) return null; // someone else claimed it

  match.status = "active";
  match.game_id = gameId;
  match.updated_at = now;

  const game = await loadGame(gameId);
  if (game) await publishGame(game);
  publishLobby();
  publishTournaments(tournament.id);

  const people = await resolveUsers([whiteId, blackId]);
  for (const playerId of [whiteId, blackId]) {
    const opponent = playerId === whiteId ? person(people, blackId) : person(people, whiteId);
    await notifyIfOffline(playerId, {
      title: `Your ${tournament.name} match is ready`,
      body: `vs ${opponent?.name ?? "Player"}`,
      tag: `chess-tournament-${match.id}`,
      gameId,
    });
  }
  return game;
}

async function progressTournamentFrom(match: TournamentMatchRow): Promise<void> {
  const tournament = await loadTournament(match.tournament_id);
  if (!tournament || tournament.status !== "in_progress") return;
  const finalRound = Math.log2(tournament.bracket_size);

  if (match.round_no >= finalRound) {
    if (!match.winner_id) return;
    const now = Date.now();
    await plugin.db.run(
      `UPDATE tournaments SET status = 'finished', champion_id = ?, finished_at = ?, updated_at = ?
        WHERE id = ? AND status = 'in_progress'`,
      [match.winner_id, now, now, tournament.id],
    );
    publishTournaments(tournament.id);
    await notifyIfOffline(match.winner_id, {
      title: `You won ${tournament.name}!`,
      body: "The final bracket is complete.",
      tag: `chess-tournament-win-${tournament.id}`,
      tournamentId: tournament.id,
    });
    return;
  }

  const parentRound = match.round_no + 1;
  const parentSlot = Math.floor(match.slot_no / 2);
  const sources = await plugin.db.query<TournamentMatchRow>(
    `SELECT * FROM tournament_matches
      WHERE tournament_id = ? AND round_no = ? AND slot_no IN (?, ?)
      ORDER BY slot_no`,
    [tournament.id, match.round_no, parentSlot * 2, parentSlot * 2 + 1],
  );
  if (sources.length !== 2 || sources.some((source) => source.status !== "finished")) return;

  const parentRows = await plugin.db.query<TournamentMatchRow>(
    "SELECT * FROM tournament_matches WHERE tournament_id = ? AND round_no = ? AND slot_no = ?",
    [tournament.id, parentRound, parentSlot],
  );
  const parent = parentRows[0];
  if (!parent || parent.status !== "waiting") return;
  parent.player1_id = sources[0].winner_id;
  parent.player2_id = sources[1].winner_id;
  parent.updated_at = Date.now();
  await plugin.db.run(
    "UPDATE tournament_matches SET player1_id = ?, player2_id = ?, updated_at = ? WHERE id = ? AND status = 'waiting'",
    [parent.player1_id, parent.player2_id, parent.updated_at, parent.id],
  );

  if (parent.player1_id && parent.player2_id) {
    // Both callers of a concurrent double-advance reach here; the claim
    // inside createTournamentGame lets exactly one of them create the game.
    await createTournamentGame(parent, tournament);
  } else {
    // A bye propagates: the sole player walks over to the next round.
    await finishTournamentMatch(parent, parent.player1_id ?? parent.player2_id);
  }
}

async function finishTournamentMatch(
  match: TournamentMatchRow,
  winnerId: string | null,
): Promise<void> {
  const now = Date.now();
  const claim = await plugin.db.run(
    `UPDATE tournament_matches SET status = 'finished', winner_id = ?, updated_at = ?
      WHERE id = ? AND status IN ('waiting', 'active')`,
    [winnerId, now, match.id],
  );
  if (claim.changes === 0) return;
  match.status = "finished";
  match.winner_id = winnerId;
  match.updated_at = now;
  publishTournaments(match.tournament_id);
  await progressTournamentFrom(match);
}

/** Hook from finishGame: routes a finished tournament game into the bracket. */
async function tournamentGameFinished(game: GameRow): Promise<void> {
  if (!game.tournament_match_id) return;
  const match = await loadTournamentMatch(game.tournament_match_id);
  if (!match || match.status !== "active" || match.game_id !== game.id) return;
  const tournament = await loadTournament(match.tournament_id);
  if (!tournament || tournament.status !== "in_progress") return;

  if (game.result === "draw") {
    // Draws never advance a bracket — replay with swapped colors. The reset
    // is claimed so a concurrent finish can't spawn two replays.
    const now = Date.now();
    const claim = await plugin.db.run(
      `UPDATE tournament_matches SET status = 'waiting', game_id = NULL,
          replay_count = ?, updated_at = ?
        WHERE id = ? AND status = 'active' AND game_id = ?`,
      [match.replay_count + 1, now, match.id, game.id],
    );
    if (claim.changes === 0) return;
    match.status = "waiting";
    match.game_id = null;
    match.replay_count += 1;
    match.updated_at = now;
    await createTournamentGame(match, tournament);
    return;
  }
  await finishTournamentMatch(match, game.winner_id);
}

plugin.handle("tournament.list", async (_params, user) => {
  const rows = await plugin.db.query<TournamentRow>(
    `SELECT * FROM tournaments
      WHERE status <> 'cancelled'
      ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'registration' THEN 1 ELSE 2 END,
        updated_at DESC LIMIT 50`,
  );
  const counts = await plugin.db.query<{ tournament_id: string; n: number }>(
    "SELECT tournament_id, COUNT(*) AS n FROM tournament_entries GROUP BY tournament_id",
  );
  const countMap = new Map(counts.map((row) => [row.tournament_id, row.n]));
  const people = await resolveUsers(rows.flatMap((row) => [row.created_by, row.champion_id]));
  return {
    meId: user.id,
    tournaments: rows.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      bracketSize: row.bracket_size,
      entrantCount: countMap.get(row.id) ?? 0,
      seeding: row.seeding,
      creator: person(people, row.created_by),
      champion: person(people, row.champion_id),
      isCreator: row.created_by === user.id,
      updatedAt: row.updated_at,
    })),
  };
});

plugin.handle("tournament.get", async (params, user) => {
  const id = reqString(asRecord(params), "tournamentId");
  const tournament = await loadTournament(id);
  if (!tournament || tournament.status === "cancelled") throw new Error("Tournament not found.");
  const entries = await plugin.db.query<{ user_id: string; seed: number | null; joined_at: number }>(
    "SELECT * FROM tournament_entries WHERE tournament_id = ? ORDER BY COALESCE(seed, 999), joined_at",
    [id],
  );
  const matches = await plugin.db.query<TournamentMatchRow>(
    "SELECT * FROM tournament_matches WHERE tournament_id = ? ORDER BY round_no, slot_no",
    [id],
  );
  const ids: Array<string | null> = [
    tournament.created_by, tournament.champion_id,
    ...entries.map((e) => e.user_id),
    ...matches.flatMap((m) => [m.player1_id, m.player2_id, m.winner_id]),
  ];
  const people = await resolveUsers(ids);
  const playerDto = (playerId: string | null) => person(people, playerId);
  return {
    id: tournament.id,
    name: tournament.name,
    status: tournament.status,
    bracketSize: tournament.bracket_size,
    seeding: tournament.seeding,
    creator: playerDto(tournament.created_by),
    champion: playerDto(tournament.champion_id),
    isCreator: tournament.created_by === user.id,
    isEntered: entries.some((entry) => entry.user_id === user.id),
    entries: entries.map((entry) => ({
      ...playerDto(entry.user_id),
      seed: entry.seed,
      joinedAt: entry.joined_at,
    })),
    matches: matches.map((match) => ({
      id: match.id,
      round: match.round_no,
      slot: match.slot_no,
      player1: playerDto(match.player1_id),
      player2: playerDto(match.player2_id),
      winnerId: match.winner_id,
      status: match.status,
      gameId: match.game_id,
      replayCount: match.replay_count,
    })),
    createdAt: tournament.created_at,
    startedAt: tournament.started_at,
    finishedAt: tournament.finished_at,
  };
});

plugin.handle("tournament.create", async (params, user) => {
  const p = asRecord(params);
  const name = String(p["name"] ?? "").trim();
  const bracketSize = Number(p["bracketSize"] ?? 8);
  const seeding = String(p["seeding"] ?? "elo");
  if (name.length < 3 || name.length > 50) {
    throw new Error("Tournament names must be 3–50 characters.");
  }
  if (![4, 8, 16].includes(bracketSize)) throw new Error("Bracket size must be 4, 8, or 16.");
  if (seeding !== "elo" && seeding !== "random") throw new Error("Unknown seeding method.");

  const now = Date.now();
  const id = crypto.randomUUID();
  await plugin.db.batch([
    {
      sql: `INSERT INTO tournaments
        (id, created_by, name, status, bracket_size, seeding,
         champion_id, created_at, started_at, finished_at, updated_at)
        VALUES (?, ?, ?, 'registration', ?, ?, NULL, ?, NULL, NULL, ?)`,
      params: [id, user.id, name, bracketSize, seeding, now, now],
    },
    {
      sql: "INSERT INTO tournament_entries (tournament_id, user_id, seed, joined_at) VALUES (?, ?, NULL, ?)",
      params: [id, user.id, now],
    },
  ]);
  publishTournaments(id);
  return { id };
});

plugin.handle("tournament.join", async (params, user) => {
  const id = reqString(asRecord(params), "tournamentId");
  // Capacity + registration state are enforced inside the INSERT itself, so
  // two concurrent joins at bracket_size-1 can't both slip in.
  const res = await plugin.db.run(
    `INSERT INTO tournament_entries (tournament_id, user_id, seed, joined_at)
     SELECT ?, ?, NULL, ?
      WHERE (SELECT COUNT(*) FROM tournament_entries WHERE tournament_id = ?)
              < (SELECT bracket_size FROM tournaments WHERE id = ?)
        AND EXISTS (SELECT 1 FROM tournaments WHERE id = ? AND status = 'registration')
     ON CONFLICT DO NOTHING`,
    [id, user.id, Date.now(), id, id, id],
  );
  if (res.changes === 0) {
    const already = await plugin.db.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM tournament_entries WHERE tournament_id = ? AND user_id = ?",
      [id, user.id],
    );
    if ((already[0]?.n ?? 0) > 0) return { ok: true }; // idempotent
    const tournament = await loadTournament(id);
    if (!tournament || tournament.status !== "registration") {
      throw new Error("Registration is closed.");
    }
    throw new Error("This tournament is full.");
  }
  publishTournaments(id);
  return { ok: true };
});

plugin.handle("tournament.leave", async (params, user) => {
  const id = reqString(asRecord(params), "tournamentId");
  const tournament = await loadTournament(id);
  if (!tournament || tournament.status !== "registration") {
    throw new Error("Registration is closed.");
  }
  if (tournament.created_by === user.id) {
    throw new Error("The organizer can't leave — cancel the tournament instead.");
  }
  await plugin.db.run(
    `DELETE FROM tournament_entries
      WHERE tournament_id = ? AND user_id = ?
        AND EXISTS (SELECT 1 FROM tournaments WHERE id = ? AND status = 'registration')`,
    [id, user.id, id],
  );
  publishTournaments(id);
  return { ok: true };
});

plugin.handle("tournament.cancel", async (params, user) => {
  const id = reqString(asRecord(params), "tournamentId");
  const tournament = await loadTournament(id);
  if (!tournament) throw new Error("Tournament not found.");
  if (tournament.created_by !== user.id) {
    throw new Error("Only the tournament creator can cancel it.");
  }
  const claim = await plugin.db.run(
    "UPDATE tournaments SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'registration'",
    [Date.now(), id],
  );
  if (claim.changes === 0) throw new Error("A started tournament cannot be cancelled.");
  publishTournaments(id);
  return { ok: true };
});

plugin.handle("tournament.start", async (params, user) => {
  const id = reqString(asRecord(params), "tournamentId");
  const tournament = await loadTournament(id);
  if (!tournament) throw new Error("Tournament not found.");
  if (tournament.created_by !== user.id) {
    throw new Error("Only the tournament creator can start it.");
  }
  if (tournament.status !== "registration") {
    throw new Error("This tournament has already started.");
  }
  const entries = await plugin.db.query<{ user_id: string; joined_at: number }>(
    "SELECT user_id, joined_at FROM tournament_entries WHERE tournament_id = ?",
    [id],
  );
  if (entries.length < 2) throw new Error("At least two players are required.");
  if (entries.length > tournament.bracket_size) {
    throw new Error("More entrants than bracket seats — this should not happen.");
  }

  if (tournament.seeding === "elo") {
    const ratings = await Promise.all(
      entries.map(async (entry) => ({
        ...entry,
        rating: (await loadStats(entry.user_id)).rating,
      })),
    );
    ratings.sort((a, b) => b.rating - a.rating || a.joined_at - b.joined_at);
    entries.splice(0, entries.length, ...ratings);
  } else {
    for (let i = entries.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [entries[i], entries[j]] = [entries[j], entries[i]];
    }
  }

  const now = Date.now();
  const rounds = Math.log2(tournament.bracket_size);
  const positions = seedPositions(tournament.bracket_size);
  const bySeed = new Map(entries.map((entry, index) => [index + 1, entry.user_id]));
  const statements: Array<{ sql: string; params: unknown[] }> = [
    {
      sql: "UPDATE tournaments SET status = 'in_progress', started_at = ?, updated_at = ? WHERE id = ? AND status = 'registration'",
      params: [now, now, id],
    },
    ...entries.map((entry, index) => ({
      sql: "UPDATE tournament_entries SET seed = ? WHERE tournament_id = ? AND user_id = ?",
      params: [index + 1, id, entry.user_id] as unknown[],
    })),
  ];
  const firstRound: TournamentMatchRow[] = [];
  for (let round = 1; round <= rounds; round++) {
    const matchCount = tournament.bracket_size / Math.pow(2, round);
    for (let slot = 0; slot < matchCount; slot++) {
      const match: TournamentMatchRow = {
        id: crypto.randomUUID(), tournament_id: id, round_no: round, slot_no: slot,
        player1_id: null, player2_id: null, winner_id: null, status: "waiting",
        game_id: null, replay_count: 0, created_at: now, updated_at: now,
      };
      if (round === 1) {
        match.player1_id = bySeed.get(positions[slot * 2]) ?? null;
        match.player2_id = bySeed.get(positions[slot * 2 + 1]) ?? null;
        firstRound.push(match);
      }
      statements.push({
        sql: `INSERT INTO tournament_matches
          (id, tournament_id, round_no, slot_no, player1_id, player2_id, winner_id,
           status, game_id, replay_count, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL, 'waiting', NULL, 0, ?, ?)`,
        params: [match.id, id, round, slot, match.player1_id, match.player2_id, now, now],
      });
    }
  }
  // A concurrent double-start aborts on the UNIQUE(tournament_id, round_no,
  // slot_no) index and rolls back. The one race that can still commit with a
  // failed claim is a concurrent cancel — detect it and clean up after.
  const results = await plugin.db.batch(statements);
  if ((results[0]?.changes ?? 0) === 0) {
    await plugin.db.batch([
      { sql: "DELETE FROM tournament_matches WHERE tournament_id = ?", params: [id] },
      { sql: "UPDATE tournament_entries SET seed = NULL WHERE tournament_id = ?", params: [id] },
    ]);
    throw new Error("This tournament can no longer be started.");
  }
  tournament.status = "in_progress";
  tournament.started_at = now;
  tournament.updated_at = now;

  for (const match of firstRound) {
    if (match.player1_id && match.player2_id) await createTournamentGame(match, tournament);
    else await finishTournamentMatch(match, match.player1_id ?? match.player2_id);
  }
  publishTournaments(id);
  return { ok: true };
});

// Organizer awards a walkover when a player has gone AWOL — without this an
// untimed bracket can stall forever on one absent player.
plugin.handle("tournament.forfeit", async (params, user) => {
  const p = asRecord(params);
  const matchId = reqString(p, "matchId");
  const playerId = reqString(p, "userId");

  const match = await loadTournamentMatch(matchId);
  if (!match) throw new Error("Match not found.");
  const tournament = await loadTournament(match.tournament_id);
  if (!tournament || tournament.status !== "in_progress") {
    throw new Error("This tournament is not in progress.");
  }
  if (tournament.created_by !== user.id) {
    throw new Error("Only the organizer can award a forfeit.");
  }
  if (match.status === "finished") throw new Error("This match is already decided.");
  if (!match.player1_id || !match.player2_id) {
    throw new Error("This match is still waiting on an earlier round.");
  }
  if (playerId !== match.player1_id && playerId !== match.player2_id) {
    throw new Error("That player is not in this match.");
  }
  const winnerId = playerId === match.player1_id ? match.player2_id : match.player1_id;

  if (match.status === "active" && match.game_id) {
    const g = await loadGame(match.game_id);
    if (g && g.status === "active") {
      // Finish the live game as a forfeit loss; the finish hook advances the
      // bracket. finishGame returning null means it just ended on its own.
      const result = g.white_id === playerId ? "black" : "white";
      await finishGame(g, result, "forfeit", user.id);
      return { ok: true };
    }
    // Game row missing or already terminal but the match is stuck active —
    // fall through and finish the match directly (self-heal).
  }
  await finishTournamentMatch(match, winnerId);
  return { ok: true };
});
