// Backend entry — runs as a Bun subprocess inside the server container.
//
// Authoritative chess engine. Every move is validated here with chess.js from
// the position stored in the database, so clients can never make an illegal or
// out-of-turn move, and a game survives disconnects/restarts because its whole
// state lives in SQLite (that is what lets players resume where they left off).
//
// Handlers are registered SYNCHRONOUSLY at module top level; async setup only
// after that. See AGENTS.md for the full SDK reference.
import { createPlugin } from "@uncorded/plugin-sdk";
import { Chess } from "chess.js";

const plugin = createPlugin();

const START_FEN =
  "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type GameStatus = "open" | "active" | "finished" | "aborted";
type Result = "white" | "black" | "draw" | null;

interface GameRow {
  id: string;
  white_id: string;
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
}

// ---------------------------------------------------------------------------
// User resolution (core cache is always available, no capability required)
// ---------------------------------------------------------------------------

async function resolveUsers(ids: string[]): Promise<Map<string, Person>> {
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
      });
    }
  } catch {
    // Fall through — unresolved ids get a placeholder below.
  }
  for (const id of unique) {
    if (!map.has(id)) map.set(id, { id, name: "Player", avatarUrl: null });
  }
  return map;
}

function person(map: Map<string, Person>, id: string | null): Person | null {
  if (!id) return null;
  return map.get(id) ?? { id, name: "Player", avatarUrl: null };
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
  };
}

async function loadGame(id: string): Promise<GameRow | null> {
  const rows = await plugin.db.query<GameRow>(
    "SELECT * FROM games WHERE id = ?",
    [id],
  );
  return rows[0] ?? null;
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

async function upsertStats(s: StatsRow, now: number): Promise<void> {
  await plugin.db.run(
    `INSERT INTO stats (user_id, rating, wins, losses, draws, games, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       rating = excluded.rating,
       wins = excluded.wins,
       losses = excluded.losses,
       draws = excluded.draws,
       games = excluded.games,
       updated_at = excluded.updated_at`,
    [s.user_id, s.rating, s.wins, s.losses, s.draws, s.games, now],
  );
}

/** Applies a finished-game result to both players' ELO + W/L/D records. */
async function applyResult(
  whiteId: string,
  blackId: string,
  result: Exclude<Result, null>,
  now: number,
): Promise<void> {
  const w = await loadStats(whiteId);
  const b = await loadStats(blackId);

  const scoreW = result === "white" ? 1 : result === "draw" ? 0.5 : 0;
  const scoreB = 1 - scoreW;

  const expW = expectedScore(w.rating, b.rating);
  const expB = expectedScore(b.rating, w.rating);

  w.rating = Math.round(w.rating + K * (scoreW - expW));
  b.rating = Math.round(b.rating + K * (scoreB - expB));

  w.games += 1;
  b.games += 1;
  if (result === "white") {
    w.wins += 1;
    b.losses += 1;
  } else if (result === "black") {
    b.wins += 1;
    w.losses += 1;
  } else {
    w.draws += 1;
    b.draws += 1;
  }

  await upsertStats(w, now);
  await upsertStats(b, now);
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

async function publishGame(g: GameRow): Promise<void> {
  const people = await resolveUsers([g.white_id, g.black_id ?? ""]);
  plugin.events.publish(`chess.game.${g.id}`, gameSummary(g, people));
}

function publishLobby(): void {
  // Lightweight nudge — clients refetch the lobby on their own perspective.
  plugin.events.publish("chess.lobby", { at: Date.now() });
}

function publishLeaderboard(): void {
  plugin.events.publish("chess.leaderboard", { at: Date.now() });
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

// Lobby: the caller's in-progress games (to resume) + open challenges to join.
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

  const ids: string[] = [];
  for (const g of [...mine, ...open]) {
    ids.push(g.white_id);
    if (g.black_id) ids.push(g.black_id);
  }
  const people = await resolveUsers(ids);

  return {
    me: { id: user.id, name: user.displayName, avatarUrl: user.avatarUrl },
    myGames: mine.map((g) => withViewer(gameSummary(g, people), user.id)),
    openGames: open.map((g) => withViewer(gameSummary(g, people), user.id)),
  };
});

// Full state for one game: position, move list, players, and viewer perspective.
plugin.handle("getGame", async (params, user) => {
  const id = String((params as Record<string, unknown>)["gameId"] ?? "");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");

  const moves = await plugin.db.query<MoveRow>(
    "SELECT ply, color, san, uci FROM moves WHERE game_id = ? ORDER BY ply ASC",
    [id],
  );
  const people = await resolveUsers([g.white_id, g.black_id ?? ""]);
  return {
    game: withViewer(gameSummary(g, people), user.id),
    moves: moves.map((m) => ({
      ply: m.ply,
      color: m.color,
      san: m.san,
      uci: m.uci,
    })),
  };
});

// Create a new game as an open challenge. color: white | black | random.
plugin.handle("createGame", async (params, user) => {
  const p = params as Record<string, unknown>;
  let color = String(p["color"] ?? "random");
  if (color === "random") color = Math.random() < 0.5 ? "white" : "black";
  if (color !== "white" && color !== "black") color = "white";

  const now = Date.now();
  // The creator occupies their chosen seat; the other seat stays null until a
  // joiner fills it (that empty seat is what makes the game "joinable").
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
  };

  await plugin.db.run(
    `INSERT INTO games
       (id, white_id, black_id, status, result, result_reason, winner_id,
        fen, turn, in_check, last_from, last_to, draw_offer_by,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      g.id,
      g.white_id,
      g.black_id,
      g.status,
      g.result,
      g.result_reason,
      g.winner_id,
      g.fen,
      g.turn,
      g.in_check,
      g.last_from,
      g.last_to,
      g.draw_offer_by,
      g.created_at,
      g.updated_at,
    ],
  );

  publishLobby();
  const people = await resolveUsers([user.id]);
  return withViewer(gameSummary(g, people), user.id);
});

// Join an open challenge, filling the empty color and starting the game.
plugin.handle("joinGame", async (params, user) => {
  const id = String((params as Record<string, unknown>)["gameId"] ?? "");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "open") throw new Error("This game is no longer open.");

  const now = Date.now();
  if (!g.white_id) {
    if (g.black_id === user.id) throw new Error("You already created this game.");
    g.white_id = user.id;
  } else if (!g.black_id) {
    if (g.white_id === user.id) throw new Error("You already created this game.");
    g.black_id = user.id;
  } else {
    throw new Error("This game is already full.");
  }
  g.status = "active";
  g.updated_at = now;

  await plugin.db.run(
    "UPDATE games SET white_id = ?, black_id = ?, status = ?, updated_at = ? WHERE id = ?",
    [g.white_id, g.black_id, g.status, g.updated_at, g.id],
  );

  await publishGame(g);
  publishLobby();

  const people = await resolveUsers([g.white_id, g.black_id ?? ""]);
  return withViewer(gameSummary(g, people), user.id);
});

// Cancel an open challenge you created (before anyone joins).
plugin.handle("abortGame", async (params, user) => {
  const id = String((params as Record<string, unknown>)["gameId"] ?? "");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "open") throw new Error("Only open challenges can be cancelled.");
  if (g.white_id !== user.id && g.black_id !== user.id) {
    throw new Error("This is not your game.");
  }
  g.status = "aborted";
  g.updated_at = Date.now();
  await plugin.db.run(
    "UPDATE games SET status = ?, updated_at = ? WHERE id = ?",
    [g.status, g.updated_at, g.id],
  );
  publishLobby();
  return { ok: true };
});

/** Shared finish path: writes result, updates ELO, publishes. */
async function finishGame(
  g: GameRow,
  result: Exclude<Result, null>,
  reason: string,
): Promise<GameRow> {
  const now = Date.now();
  g.status = "finished";
  g.result = result;
  g.result_reason = reason;
  g.winner_id =
    result === "white" ? g.white_id : result === "black" ? g.black_id : null;
  g.draw_offer_by = null;
  g.updated_at = now;

  await plugin.db.run(
    `UPDATE games SET status = ?, result = ?, result_reason = ?, winner_id = ?,
        draw_offer_by = NULL, updated_at = ? WHERE id = ?`,
    [g.status, g.result, g.result_reason, g.winner_id, g.updated_at, g.id],
  );

  if (g.black_id) {
    await applyResult(g.white_id, g.black_id, result, now);
  }
  await publishGame(g);
  publishLobby();
  publishLeaderboard();
  return g;
}

// The core move handler. Validates turn + legality against the stored FEN.
plugin.handle("makeMove", async (params, user) => {
  const p = params as Record<string, unknown>;
  const id = String(p["gameId"] ?? "");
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

  const chess = new Chess(g.fen);
  let move;
  try {
    move = chess.move({ from, to, promotion });
  } catch {
    throw new Error("Illegal move.");
  }
  if (!move) throw new Error("Illegal move.");

  const now = Date.now();
  const ply =
    (
      await plugin.db.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM moves WHERE game_id = ?",
        [id],
      )
    )[0].n + 1;

  await plugin.db.run(
    `INSERT INTO moves
       (id, game_id, ply, color, san, uci, mover_id, fen_after, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      crypto.randomUUID(),
      id,
      ply,
      myColor,
      move.san,
      move.from + move.to + (move.promotion ?? ""),
      user.id,
      chess.fen(),
      now,
    ],
  );

  g.fen = chess.fen();
  g.turn = chess.turn();
  g.in_check = chess.inCheck() ? 1 : 0;
  g.last_from = move.from;
  g.last_to = move.to;
  g.draw_offer_by = null; // any move withdraws an outstanding draw offer
  g.updated_at = now;

  await plugin.db.run(
    `UPDATE games SET fen = ?, turn = ?, in_check = ?, last_from = ?, last_to = ?,
        draw_offer_by = NULL, updated_at = ? WHERE id = ?`,
    [g.fen, g.turn, g.in_check, g.last_from, g.last_to, g.updated_at, g.id],
  );

  if (chess.isGameOver()) {
    if (chess.isCheckmate()) {
      // The side that just moved delivered mate.
      await finishGame(g, myColor === "w" ? "white" : "black", "checkmate");
    } else if (chess.isStalemate()) {
      await finishGame(g, "draw", "stalemate");
    } else if (chess.isThreefoldRepetition()) {
      await finishGame(g, "draw", "threefold repetition");
    } else if (chess.isInsufficientMaterial()) {
      await finishGame(g, "draw", "insufficient material");
    } else {
      await finishGame(g, "draw", "fifty-move rule");
    }
  } else {
    await publishGame(g);
    publishLobby();
  }

  const people = await resolveUsers([g.white_id, g.black_id ?? ""]);
  return {
    game: withViewer(gameSummary(g, people), user.id),
    san: move.san,
    ply,
  };
});

// Resign the game — the opponent wins.
plugin.handle("resignGame", async (params, user) => {
  const id = String((params as Record<string, unknown>)["gameId"] ?? "");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "active") throw new Error("This game is not in progress.");
  const myColor =
    g.white_id === user.id ? "w" : g.black_id === user.id ? "b" : null;
  if (!myColor) throw new Error("You are not a player in this game.");

  await finishGame(g, myColor === "w" ? "black" : "white", "resignation");
  return { ok: true };
});

// Offer a draw to the opponent (or accept a pending offer).
plugin.handle("offerDraw", async (params, user) => {
  const id = String((params as Record<string, unknown>)["gameId"] ?? "");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "active") throw new Error("This game is not in progress.");
  const isPlayer = g.white_id === user.id || g.black_id === user.id;
  if (!isPlayer) throw new Error("You are not a player in this game.");

  // Accepting the opponent's pending offer.
  if (g.draw_offer_by && g.draw_offer_by !== user.id) {
    await finishGame(g, "draw", "agreement");
    return { drawn: true };
  }

  g.draw_offer_by = user.id;
  g.updated_at = Date.now();
  await plugin.db.run(
    "UPDATE games SET draw_offer_by = ?, updated_at = ? WHERE id = ?",
    [g.draw_offer_by, g.updated_at, g.id],
  );
  await publishGame(g);
  return { offered: true };
});

// Decline / withdraw a pending draw offer.
plugin.handle("declineDraw", async (params, user) => {
  const id = String((params as Record<string, unknown>)["gameId"] ?? "");
  const g = await loadGame(id);
  if (!g) throw new Error("Game not found.");
  if (g.status !== "active") return { ok: true };
  const isPlayer = g.white_id === user.id || g.black_id === user.id;
  if (!isPlayer) throw new Error("You are not a player in this game.");

  g.draw_offer_by = null;
  g.updated_at = Date.now();
  await plugin.db.run(
    "UPDATE games SET draw_offer_by = NULL, updated_at = ? WHERE id = ?",
    [g.updated_at, g.id],
  );
  await publishGame(g);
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
