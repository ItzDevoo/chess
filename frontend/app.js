// Chess plugin frontend.
//
// One HTML file plays two roles, chosen by the surface it is mounted in:
//   • the main panel  → lobby ⇄ board ⇄ tournaments single-page app
//   • the "leaderboard" rail surface → server-wide ELO table
//
// chess.js runs here purely for UX (legal-move dots, promotion detection,
// optimistic moves, animations, captured-piece tallies, replay). The backend
// is authoritative — it re-validates every move — so nothing here can cheat
// the game state.
import { Chess } from "./vendor/chess.js?v=1.0.5";
import { createBoard } from "./board.js?v=1.0.5";
import { PIECE_NAME, installPieceSprite, pieceSvg } from "./pieces.js?v=1.0.5";

const U = window.UncodedPlugin;
const app = document.getElementById("app");

const START_COUNT = { p: 8, n: 2, b: 2, r: 2, q: 1 };
const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

let sdk;

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function colorFor(seed) {
  let h = 0;
  const s = String(seed || "?");
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360} 55% 45%)`;
}

function safeUrl(u) {
  try {
    return U.isSafeAvatarUrl ? U.isSafeAvatarUrl(u) : /^https?:\/\//.test(u);
  } catch {
    return false;
  }
}

function showUserCard(person) {
  try {
    sdk.platform?.userCard?.show({
      userId: person.id,
      displayName: person.name,
      avatarUrl: person.avatarUrl,
    });
  } catch {
    /* userCard not available in this shell */
  }
}

function avatarEl(person, size = 30) {
  const span = el("span", "avatar");
  span.style.width = span.style.height = size + "px";
  if (person?.avatarUrl && safeUrl(person.avatarUrl)) {
    const img = el("img");
    img.src = person.avatarUrl;
    img.alt = "";
    span.appendChild(img);
  } else {
    span.textContent = (person?.name || "?").trim().charAt(0).toUpperCase();
    span.style.background = colorFor(person?.id || person?.name);
  }
  if (person?.id) {
    span.addEventListener("click", (e) => {
      e.stopPropagation();
      showUserCard(person);
    });
  }
  return span;
}

let toastTimer;
function toast(msg, kind = "error") {
  let t = document.querySelector(".toast");
  if (!t) {
    t = el("div", "toast");
    document.body.appendChild(t);
  }
  t.className = "toast " + kind;
  t.textContent = msg;
  requestAnimationFrame(() => t.classList.add("show"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}

function errText(e) {
  return (e && (e.message || e.reason)) || "Something went wrong.";
}

function errorState(message, retryLabel, onRetry) {
  const box = el("div", "empty error");
  box.appendChild(el("div", null, message));
  const btn = el("button", "btn ghost sm", retryLabel);
  btn.style.marginTop = "0.6rem";
  btn.onclick = onRetry;
  box.appendChild(btn);
  return box;
}

// A styled confirm dialog rendered inside the iframe (full animation control).
function confirmDialog({ title, message, confirmLabel = "Confirm", danger }) {
  return new Promise((resolve) => {
    const overlay = el("div", "overlay");
    const modal = el("div", "modal");
    if (title) modal.appendChild(el("h2", null, title));
    if (message) modal.appendChild(el("p", null, message));
    const actions = el("div", "modal-actions");
    const cancel = el("button", "btn ghost", "Cancel");
    const ok = el("button", "btn " + (danger ? "danger" : "primary"), confirmLabel);
    actions.append(cancel, ok);
    modal.appendChild(actions);
    overlay.appendChild(modal);
    const close = (v) => {
      overlay.remove();
      resolve(v);
    };
    cancel.onclick = () => close(false);
    ok.onclick = () => close(true);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close(false);
    });
    document.body.appendChild(overlay);
  });
}

// ---------------------------------------------------------------------------
// App state
// ---------------------------------------------------------------------------

const state = {
  // Start outside every rendered view so the initial handleNav(null) call
  // cannot be mistaken for a redundant lobby re-selection. Otherwise boot
  // leaves index.html's loading spinner in place forever.
  view: "boot", // 'boot' | 'lobby' | 'board' | 'tournaments'
  lobby: null,
  gameId: null,
  game: null,
  moves: [],
  selected: null,
  chess: null, // mirror of the live server position, UX only
  pending: false, // an optimistic move is awaiting server confirmation
  replayPly: null, // null = live; 0..N = viewing that ply
  flipped: false, // manual board flip, on top of the automatic seat-based view
  prevPosition: null, // last rendered position map, for move animations
  tSelectedId: null, // tournaments: open detail
  tCreating: false,
};
let lobbySub = null;
let gameSub = null;
let tourneySub = null;
let lobbyGen = 0;
let gameGen = 0;
let tourneyGen = 0;
let boardApi = null; // persistent board renderer for the current game
let boardUi = null; // persistent scaffold containers for the board view

function clearSubs() {
  for (const unsub of [lobbySub, gameSub, tourneySub]) {
    try {
      unsub?.();
    } catch {
      /* ignore */
    }
  }
  lobbySub = gameSub = tourneySub = null;
}

// ---------------------------------------------------------------------------
// Boot — branch on the surface we were mounted in
// ---------------------------------------------------------------------------

boot();

async function boot() {
  // Before anything renders: both surfaces (panel and leaderboard rail) draw pieces, and
  // a <use> whose symbol is not in the document renders nothing at all.
  installPieceSprite();
  try {
    sdk = await U.createPluginFrontend();
  } catch (e) {
    app.innerHTML = "";
    app.appendChild(el("div", "empty", "Could not connect to the shell."));
    return;
  }

  const surface = sdk.surface || {};
  if (surface.itemId === "leaderboard") {
    runLeaderboard();
    return;
  }

  // Sidebar re-selection and notification deep links both land here.
  sdk.onNavigate?.((nav) => handleNav(nav));
  handleNav(null);

  // Events are the primary refresh path, but a dropped frame must not freeze
  // the app forever: refetch whatever is on screen when the user comes back.
  const refetch = () => {
    if (state.view === "lobby") loadLobby();
    else if (state.view === "board" && state.gameId) loadGame(false);
    else if (state.view === "tournaments") renderTournaments();
  };
  // Recover from a dropped event when the tab returns to the foreground.
  // NOTE: do NOT also listen on window "focus" — inside the sandboxed iframe
  // that fires on every click that focuses the frame, so it would refetch and
  // fully re-render (a visible flash) on each click. visibilitychange is the
  // correct, click-agnostic signal for "the tab came back".
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refetch();
  });

  // Replay stepping with ← / → while on the board.
  document.addEventListener("keydown", (e) => {
    if (state.view !== "board" || !state.moves.length) return;
    if (e.key === "ArrowLeft") {
      stepReplay(-1);
      e.preventDefault();
    } else if (e.key === "ArrowRight") {
      stepReplay(1);
      e.preventDefault();
    }
  });
}

function handleNav(nav) {
  const n = nav ?? {};
  const context = n.context ?? n.deepLink?.context ?? {};
  const gameId = context.gameId ?? n.gameId ?? null;
  // The host re-fires onNavigate when the panel is re-focused/clicked, not just
  // on genuine navigation. Re-running openGame/showTournaments/showLobby tears
  // the whole shell down and rebuilds it (spinner + flash) on every click, so
  // no-op when the requested target is already the one on screen.
  if (gameId) {
    if (state.view === "board" && state.gameId === String(gameId)) return;
    openGame(String(gameId));
    return;
  }
  const tournamentId = context.tournamentId ?? null;
  if (tournamentId) {
    if (state.view === "tournaments" && state.tSelectedId === String(tournamentId)) return;
    showTournaments(String(tournamentId));
    return;
  }
  if (state.view === "lobby") return;
  showLobby();
}

// ---------------------------------------------------------------------------
// Shell (topbar + scroll region)
// ---------------------------------------------------------------------------

function renderShell() {
  app.innerHTML = "";

  const bar = el("div", "topbar");
  if (state.view === "board") {
    const back = el("button", "btn ghost sm", "‹ Lobby");
    back.id = "backbtn";
    back.onclick = () => showLobby();
    bar.appendChild(back);
  } else if (state.view === "tournaments") {
    const back = el("button", "btn ghost sm", "‹ Lobby");
    back.onclick = () => showLobby();
    bar.appendChild(back);
  }
  const title = el("h1");
  title.append(el("span", "logo", "♚"), document.createTextNode("Chess"));
  bar.appendChild(title);
  bar.appendChild(el("div", "spacer"));

  if (state.view === "lobby") {
    const tn = el("button", "btn ghost sm", "⚔ Tournaments");
    tn.onclick = () => showTournaments();
    bar.appendChild(tn);
  }
  const lb = el("button", "btn ghost sm", "🏆 Leaderboard");
  lb.onclick = openLeaderboard;
  bar.appendChild(lb);

  if (state.view === "lobby") {
    const nw = el("button", "btn primary sm", "＋ New Game");
    nw.onclick = openNewGameModal;
    bar.appendChild(nw);
  }

  const scroll = el("div", "scroll");
  scroll.id = "scroll";
  app.append(bar, scroll);
}

function scrollEl() {
  return document.getElementById("scroll");
}

function spinnerView() {
  const w = el("div", "view");
  w.appendChild(el("div", "spin"));
  return w;
}

// ===========================================================================
// LOBBY
// ===========================================================================

function showLobby() {
  state.view = "lobby";
  state.gameId = null;
  clearSubs();
  renderShell();
  scrollEl().appendChild(spinnerView());
  // Subscribe before the fetch so an event landing mid-fetch isn't lost.
  lobbySub = sdk.subscribe("chess.lobby", () => {
    if (state.view === "lobby") loadLobby();
  });
  loadLobby();
}

async function loadLobby() {
  const gen = ++lobbyGen;
  try {
    const lobby = await sdk.request("getLobby", {});
    if (gen !== lobbyGen) return; // a newer load superseded this one
    state.lobby = lobby;
  } catch (e) {
    if (gen !== lobbyGen) return;
    if (state.view === "lobby" && !state.lobby) {
      const scroll = scrollEl();
      if (scroll) {
        scroll.innerHTML = "";
        scroll.appendChild(errorState(errText(e), "Retry", () => showLobby()));
      }
    } else {
      toast(errText(e));
    }
    return;
  }
  if (state.view === "lobby") renderLobby();
}

function renderLobby() {
  const scroll = scrollEl();
  if (!scroll) return;
  scroll.innerHTML = "";
  const view = el("div", "view");

  const lobby = state.lobby || { myGames: [], openGames: [], liveGames: [], recentGames: [] };

  // Your games (resume where you left off).
  view.appendChild(el("div", "section-title", "Your games"));
  if (lobby.myGames.length === 0) {
    view.appendChild(
      el("div", "empty", "No games in progress. Start one to challenge the server."),
    );
  } else {
    const cards = el("div", "cards");
    lobby.myGames.forEach((g) => cards.appendChild(lobbyCard(g, "mine")));
    view.appendChild(cards);
  }

  // Open challenges to join.
  view.appendChild(el("div", "section-title", "Open challenges"));
  if (lobby.openGames.length === 0) {
    view.appendChild(el("div", "empty", "No open challenges right now."));
  } else {
    const cards = el("div", "cards");
    lobby.openGames.forEach((g) => cards.appendChild(lobbyCard(g, "open")));
    view.appendChild(cards);
  }

  // Live games between other people — spectate. Only rendered when there is
  // something to watch, so a quiet server does not grow an empty section.
  if ((lobby.liveGames || []).length > 0) {
    view.appendChild(el("div", "section-title", "Live now"));
    const cards = el("div", "cards");
    lobby.liveGames.forEach((g) => cards.appendChild(lobbyCard(g, "live")));
    view.appendChild(cards);
  }

  // Recent results — click through to review the game move by move.
  if ((lobby.recentGames || []).length > 0) {
    view.appendChild(el("div", "section-title", "Recent games"));
    const cards = el("div", "cards");
    lobby.recentGames.forEach((g) => cards.appendChild(recentCard(g)));
    view.appendChild(cards);
  }

  scroll.appendChild(view);
}

function lobbyCard(g, kind) {
  const card = el("div", "card");

  const white = g.white || null;
  const black = g.black || null;
  card.appendChild(avatarEl(kind === "open" ? white || black : kind === "live" ? white || black : opponentOf(g) || white || black));

  const players = el("div", "players");
  const vs = el("div", "vs");
  if (kind === "open") {
    const creator = white || black;
    vs.append(el("span", null, creator?.name || "Player"));
    vs.append(el("span", "dot", "wants an opponent"));
  } else {
    vs.append(el("span", null, white?.name || "—"));
    vs.append(el("span", "dot", "vs"));
    vs.append(el("span", null, black?.name || "waiting…"));
  }
  players.appendChild(vs);

  const meta = el("div", "meta");
  if (g.tournamentId) meta.appendChild(el("span", "badge", "⚔ TOURNAMENT"));
  if (g.status === "open") {
    meta.appendChild(el("span", "badge open", "OPEN"));
    if (kind === "open") {
      // The joiner takes whichever seat is still empty.
      meta.appendChild(el("span", null, "You'll play " + (g.white ? "Black" : "White")));
    } else {
      meta.appendChild(el("span", null, "Waiting for an opponent"));
    }
  } else if (g.status === "active") {
    if (kind === "live") {
      // A spectator has no turn of their own, so name whose it is instead of
      // reporting "their turn", which reads as though the watcher were playing.
      meta.appendChild(el("span", "badge", "WATCH"));
      meta.appendChild(el("span", null, (g.turn === "w" ? "White" : "Black") + " to move"));
    } else if (g.myTurn) {
      meta.appendChild(el("span", "badge turn", "YOUR TURN"));
    } else {
      meta.appendChild(el("span", "badge", "THEIR TURN"));
    }
    if (g.inCheck) meta.appendChild(el("span", null, "Check!"));
  }
  players.appendChild(meta);
  card.appendChild(players);

  if (kind === "open") {
    const join = el("button", "btn primary sm", "Join");
    join.onclick = async (e) => {
      e.stopPropagation();
      join.disabled = true;
      try {
        const game = await sdk.request("joinGame", { gameId: g.id });
        openGame(game.id);
      } catch (err) {
        join.disabled = false;
        toast(errText(err));
      }
    };
    card.appendChild(join);
  } else if (g.status === "open") {
    // Your own open challenge — cancel it right from the lobby.
    const cancel = el("button", "btn ghost sm", "Cancel");
    cancel.onclick = async (e) => {
      e.stopPropagation();
      try {
        await sdk.request("abortGame", { gameId: g.id });
        loadLobby();
      } catch (err) {
        toast(errText(err));
      }
    };
    card.appendChild(cancel);
  }

  card.addEventListener("click", () => openGame(g.id));
  return card;
}

function opponentOf(g) {
  if (g.myColor === "w") return g.black;
  if (g.myColor === "b") return g.white;
  return null;
}

function recentCard(g) {
  const card = el("div", "card recent");
  const opp = opponentOf(g);
  card.appendChild(avatarEl(opp || g.white || g.black));

  const players = el("div", "players");
  const vs = el("div", "vs");
  let verdict = "Draw";
  let cls = "draw";
  if (g.result !== "draw" && g.myColor) {
    const won = g.result === (g.myColor === "w" ? "white" : "black");
    verdict = won ? "Won" : "Lost";
    cls = won ? "win" : "loss";
  }
  vs.append(el("span", "verdict " + cls, verdict));
  vs.append(el("span", "dot", "vs"));
  vs.append(el("span", null, opp?.name || "Player"));
  players.appendChild(vs);

  const meta = el("div", "meta");
  meta.appendChild(el("span", null, "by " + (g.resultReason || "—")));
  if (g.myRatingDelta != null) {
    const d = g.myRatingDelta;
    meta.appendChild(
      el("span", "delta " + (d >= 0 ? "up" : "down"), (d >= 0 ? "+" : "") + d),
    );
  } else {
    meta.appendChild(el("span", "badge", "UNRATED"));
  }
  players.appendChild(meta);
  card.appendChild(players);

  card.addEventListener("click", () => openGame(g.id));
  return card;
}

// ---- New game modal ----

function openNewGameModal() {
  let color = "random";
  const overlay = el("div", "overlay");
  const modal = el("div", "modal");
  modal.appendChild(el("h2", null, "New game"));
  modal.appendChild(
    el("p", null, "Create an open challenge. The first player to join takes the other colour."),
  );

  const row = el("div", "choice-row");
  const options = [
    { key: "white", glyph: "♔", label: "White" },
    { key: "random", glyph: "⚄", label: "Random" },
    { key: "black", glyph: "♚", label: "Black" },
  ];
  const choiceEls = {};
  options.forEach((o) => {
    const c = el("div", "choice" + (o.key === color ? " on" : ""));
    c.appendChild(el("span", "glyph", o.glyph));
    c.appendChild(document.createTextNode(o.label));
    c.onclick = () => {
      color = o.key;
      Object.values(choiceEls).forEach((x) => x.classList.remove("on"));
      c.classList.add("on");
    };
    choiceEls[o.key] = c;
    row.appendChild(c);
  });
  modal.appendChild(row);

  const actions = el("div", "modal-actions");
  const cancel = el("button", "btn ghost", "Cancel");
  const create = el("button", "btn primary", "Create game");
  actions.append(cancel, create);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  const close = () => overlay.remove();
  cancel.onclick = close;
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });
  create.onclick = async () => {
    create.disabled = true;
    try {
      const game = await sdk.request("createGame", { color });
      close();
      openGame(game.id);
    } catch (err) {
      create.disabled = false;
      toast(errText(err));
    }
  };
  document.body.appendChild(overlay);
}

// ===========================================================================
// BOARD
// ===========================================================================

function openGame(id) {
  state.view = "board";
  state.gameId = id;
  state.game = null;
  state.moves = [];
  state.pending = false;
  state.replayPly = null;
  state.flipped = false;
  boardApi = null;
  boardUi = null;
  clearSubs();
  renderShell();
  scrollEl().appendChild(spinnerView());
  // Subscribe before the fetch so an event landing mid-fetch isn't lost.
  gameSub = sdk.subscribe(`chess.game.${id}`, () => {
    if (state.view === "board" && state.gameId === id) loadGame(false);
  });
  loadGame(true);
}

async function loadGame(initial) {
  const gen = ++gameGen;
  const id = state.gameId;
  try {
    const res = await sdk.request("getGame", { gameId: id });
    if (gen !== gameGen || state.gameId !== id) return;
    state.game = res.game;
    state.moves = res.moves || [];
    state.chess = new Chess(res.game.fen);
    if (state.replayPly != null && state.replayPly >= state.moves.length) {
      state.replayPly = null; // caught up with live
    }
  } catch (e) {
    if (gen !== gameGen || state.gameId !== id) return;
    if (initial && state.view === "board") {
      const scroll = scrollEl();
      if (scroll) {
        scroll.innerHTML = "";
        scroll.appendChild(errorState(errText(e), "Retry", () => openGame(id)));
      }
    } else {
      toast(errText(e));
    }
    return;
  }
  if (state.view === "board") renderBoard();
}

function capturedTally(chess) {
  const cur = { w: {}, b: {} };
  for (const row of chess.board()) {
    for (const cell of row) {
      if (!cell || cell.type === "k") continue;
      cur[cell.color][cell.type] = (cur[cell.color][cell.type] || 0) + 1;
    }
  }
  // Naive missing-piece diff; a promotion shows as a phantom captured pawn.
  // Returns TYPES rather than a glyph string: the tally renders the same SVG set as
  // the board, so the two can never drift into different artwork.
  const missing = (color) => {
    const out = [];
    for (const t of ["q", "r", "b", "n", "p"]) {
      const gone = (START_COUNT[t] || 0) - (cur[color][t] || 0);
      for (let i = 0; i < gone; i++) out.push(t);
    }
    return out;
  };
  // pieces captured BY white = black's missing pieces, and vice-versa
  return { byWhite: missing("b"), byBlack: missing("w") };
}

/** The ply currently shown on the board (moves.length = live). */
function shownPly() {
  return state.replayPly == null ? state.moves.length : state.replayPly;
}

/** Position + highlights for the shown ply. */
function shownPosition() {
  const ply = shownPly();
  const live = state.replayPly == null;
  if (live) {
    return {
      chess: state.chess,
      lastFrom: state.game.lastFrom,
      lastTo: state.game.lastTo,
      live: true,
    };
  }
  const fen = ply === 0 ? START_FEN : state.moves[ply - 1].fenAfter;
  const chess = new Chess(fen);
  const uci = ply === 0 ? null : state.moves[ply - 1].uci;
  return {
    chess,
    lastFrom: uci ? uci.slice(0, 2) : null,
    lastTo: uci ? uci.slice(2, 4) : null,
    live: false,
  };
}

function setReplay(ply) {
  const max = state.moves.length;
  const clamped = Math.max(0, Math.min(max, ply));
  state.replayPly = clamped === max ? null : clamped;
  renderBoard();
}

function stepReplay(delta) {
  setReplay(shownPly() + delta);
}

// Build the persistent board scaffold once per game: the layered board plus
// slots for the strips, replay bar, status/controls, and move list. Each slot
// is updated in place on later renders, so a move never tears the board down.
function mountBoardView(scroll, viewColor) {
  scroll.innerHTML = "";
  const view = el("div", "view board-wrap");
  const topSlot = el("div", "strip-slot");
  const boardMount = el("div");
  const bottomSlot = el("div", "strip-slot");
  const replaySlot = el("div", "replay-slot");
  const infoSlot = el("div", "info-slot");
  const movesSlot = el("div", "moves-slot");
  view.append(topSlot, boardMount, bottomSlot, replaySlot, infoSlot, movesSlot);
  scroll.appendChild(view);

  boardApi = createBoard(boardMount, {
    orientation: viewColor,
    myColor: () => state.game?.myColor ?? null,
    canMove: () => {
      const g = state.game;
      return (
        state.replayPly == null &&
        !!g &&
        g.status === "active" &&
        g.myTurn &&
        !state.pending
      );
    },
    onMove: (from, to, promotion) => sendMove(from, to, promotion),
    requestPromotion: (color) => new Promise((resolve) => pickPromotion(color, resolve)),
  });
  boardUi = { view, topSlot, bottomSlot, replaySlot, infoSlot, movesSlot, first: true };
}

function renderBoard() {
  const scroll = scrollEl();
  if (!scroll) return;
  const g = state.game;
  if (!g) return;

  const pos = shownPosition();
  const myColor = g.myColor; // 'w' | 'b' | null
  // Your seat decides the default view; a spectator gets White's. `flipped` is the
  // manual override on top of that — applied HERE rather than by poking the board,
  // because renderBoard re-asserts orientation on every render and would otherwise
  // undo a flip on the next move.
  const viewColor = boardViewColor(myColor);

  // Update the topbar back button once we know this is a tournament game.
  const backbtn = document.getElementById("backbtn");
  if (backbtn && g.tournamentId) {
    backbtn.textContent = "‹ Tournament";
    backbtn.onclick = () => showTournaments(g.tournamentId);
  }

  if (!boardUi || !scroll.contains(boardUi.view)) mountBoardView(scroll, viewColor);
  if (boardApi.getOrientation() !== viewColor) boardApi.setOrientation(viewColor);

  // The first paint of a game just places pieces; every later one animates.
  boardApi.setPosition(pos.chess.fen(), {
    lastFrom: pos.lastFrom,
    lastTo: pos.lastTo,
    inCheck: pos.chess.inCheck(),
    animate: !boardUi.first,
  });
  boardUi.first = false;

  const tally = capturedTally(pos.chess);
  const topIsWhite = viewColor === "b";
  boardUi.topSlot.replaceChildren(playerStrip(g, topIsWhite ? "w" : "b", tally, pos.live));
  boardUi.bottomSlot.replaceChildren(playerStrip(g, topIsWhite ? "b" : "w", tally, pos.live));
  boardUi.replaySlot.replaceChildren(...(state.moves.length ? [replayBar()] : []));
  boardUi.infoSlot.replaceChildren(...buildInfo(g, myColor, pos));
  boardUi.movesSlot.replaceChildren(...(state.moves.length ? [moveList(state.moves)] : []));
}


// ---------------------------------------------------------------------------
// Board tools — flip and PGN export
// ---------------------------------------------------------------------------

/** The colour the board is drawn from: your seat (White for a spectator),
 *  inverted while the manual flip is on. */
function boardViewColor(myColor) {
  const base = myColor || "w";
  if (!state.flipped) return base;
  return base === "w" ? "b" : "w";
}

/** PGN result token. `*` covers in-progress games, which are legal to export —
 *  that is how you hand a live position to an engine. */
function pgnResult(g) {
  if (g.result === "white") return "1-0";
  if (g.result === "black") return "0-1";
  if (g.result === "draw") return "1/2-1/2";
  return "*";
}

function pgnDate(ms) {
  const d = new Date(ms || Date.now());
  const pad = (n) => String(n).padStart(2, "0");
  // PGN dates are YYYY.MM.DD, not ISO.
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`;
}

/** Escape a PGN tag value: the spec quotes them, so quotes and backslashes
 *  inside a display name have to be escaped or the file is malformed. */
function pgnTag(name, value) {
  const safe = String(value ?? "?")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
  return `[${name} "${safe}"]`;
}

/**
 * Build standard PGN from the move list the client already has.
 *
 * Uses the stored SAN per ply, so this is the same notation the server validated —
 * nothing is re-derived here and there is no second source of truth to drift.
 */
function buildPgn(g, moves) {
  const tags = [
    pgnTag("Event", g.tournamentId ? "UnCorded tournament" : "UnCorded chess"),
    pgnTag("Site", "UnCorded"),
    pgnTag("Date", pgnDate(g.createdAt)),
    pgnTag("White", g.white?.name || "?"),
    pgnTag("Black", g.black?.name || "?"),
    pgnTag("Result", pgnResult(g)),
  ];
  if (g.resultReason) tags.push(pgnTag("Termination", g.resultReason));

  const tokens = [];
  moves.forEach((m, i) => {
    if (i % 2 === 0) tokens.push(`${String(i / 2 + 1)}.`);
    tokens.push(m.san);
  });
  tokens.push(pgnResult(g));

  // Wrap the movetext at 80 columns, as the PGN export standard asks.
  const lines = [];
  let line = "";
  for (const t of tokens) {
    if (line.length + t.length + 1 > 80) {
      lines.push(line);
      line = "";
    }
    line = line.length === 0 ? t : `${line} ${t}`;
  }
  if (line.length > 0) lines.push(line);

  return `${tags.join("\n")}\n\n${lines.join("\n")}\n`;
}

/** Copy text, falling back to a hidden textarea where the async clipboard API is
 *  unavailable — a plugin runs in a sandboxed iframe and does not always get it. */
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path rather than reporting failure early.
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/** Flip + Copy PGN. Available to players and spectators alike, and during
 *  replay — reviewing someone else's game is exactly when you want both. */
function boardTools(g) {
  const tools = el("div", "controls board-tools");

  const flip = el("button", "btn ghost sm", "⇅ Flip board");
  flip.setAttribute("aria-pressed", state.flipped ? "true" : "false");
  flip.title = "Show the board from the other side";
  flip.onclick = () => {
    state.flipped = !state.flipped;
    renderBoard();
  };
  tools.appendChild(flip);

  if (state.moves.length > 0) {
    const copy = el("button", "btn ghost sm", "Copy PGN");
    copy.title = "Copy this game as PGN, to analyse it elsewhere";
    copy.onclick = async () => {
      const ok = await copyText(buildPgn(g, state.moves));
      toast(ok ? "PGN copied" : "Could not copy the PGN");
    };
    tools.appendChild(copy);
  }

  return tools;
}

// Status line, result/draw banners, and draw/resign controls for the current
// position — rebuilt in place each render (small, text-only: no flicker).
function buildInfo(g, myColor, pos) {
  const out = [];
  const status = el("div", "game-status");
  status.setAttribute("aria-live", "polite");
  if (!pos.live) {
    status.textContent = `Viewing move ${Math.ceil(shownPly() / 2)} · ply ${shownPly()} of ${state.moves.length}`;
    out.push(status);
  } else if (g.status === "finished") {
    out.push(resultBanner(g));
  } else if (g.status === "aborted") {
    status.textContent = "Challenge cancelled.";
    out.push(status);
  } else if (g.status === "open") {
    status.textContent = "Waiting for an opponent to join…";
    out.push(status);
    if (g.isPlayer) {
      const controls = el("div", "controls");
      const cancel = el("button", "btn ghost sm", "Cancel challenge");
      cancel.onclick = async () => {
        try {
          await sdk.request("abortGame", { gameId: g.id });
          showLobby();
        } catch (e) {
          toast(errText(e));
        }
      };
      controls.appendChild(cancel);
      out.push(controls);
    }
  } else {
    if (g.inCheck) {
      status.classList.add("check");
      status.textContent = (g.turn === myColor ? "You are" : "Opponent is") + " in check!";
    } else {
      status.textContent = g.myTurn
        ? "Your move"
        : g.isPlayer
          ? "Waiting for opponent…"
          : (g.turn === "w" ? "White" : "Black") + " to move";
    }
    out.push(status);

    // Draw offer banner
    if (g.drawOfferBy && g.isPlayer) {
      const offer = el("div", "offer");
      const myId = myColor === "w" ? g.white?.id : g.black?.id;
      if (g.drawOfferBy === myId) {
        offer.appendChild(el("span", null, "Draw offer sent"));
        const withdraw = el("button", "btn ghost sm", "Withdraw");
        withdraw.onclick = () => act("declineDraw");
        offer.appendChild(withdraw);
      } else {
        offer.appendChild(el("span", null, "Opponent offers a draw"));
        const accept = el("button", "btn primary sm", "Accept");
        accept.onclick = () => act("acceptDraw");
        const decline = el("button", "btn ghost sm", "Decline");
        decline.onclick = () => act("declineDraw");
        offer.append(accept, decline);
      }
      out.push(offer);
    }
  }

  // Draw / resign controls for the player in a live, active game.
  if (pos.live && g.status === "active" && g.isPlayer) {
    const controls = el("div", "controls");
    const draw = el("button", "btn ghost sm", "½ Offer draw");
    draw.disabled = !!g.drawOfferBy;
    draw.onclick = () => act("offerDraw");
    const resign = el("button", "btn danger sm", "⚑ Resign");
    resign.onclick = async () => {
      const ok = await confirmDialog({
        title: "Resign?",
        message: "This counts as a loss and updates your rating.",
        confirmLabel: "Resign",
        danger: true,
      });
      if (ok) act("resignGame");
    };
    controls.append(draw, resign);
    out.push(controls);
  }

  // Flip + Copy PGN, last so they sit below the game's own controls. Shown for
  // players and spectators alike, and during replay: reviewing a game you did not
  // play is exactly when you want to turn the board round and take the moves away
  // with you. An open challenge has no position worth either, so skip it there.
  if (g.status !== "open") out.push(boardTools(g));

  return out;
}

function replayBar() {
  const ply = shownPly();
  const max = state.moves.length;
  const live = state.replayPly == null;

  const bar = el("div", "replay-bar");
  const mk = (label, title, disabled, fn) => {
    const b = el("button", "btn ghost sm", label);
    b.title = title;
    b.disabled = disabled;
    b.onclick = fn;
    return b;
  };
  bar.appendChild(mk("⏮", "First position", ply === 0, () => setReplay(0)));
  bar.appendChild(mk("‹", "Previous move", ply === 0, () => stepReplay(-1)));
  const label = el(
    "span",
    "replay-pos" + (live ? " live" : ""),
    live ? "Live" : `${ply} / ${max}`,
  );
  if (!live) {
    label.title = "Back to the live position";
    label.onclick = () => setReplay(max);
    label.classList.add("clickable");
  }
  bar.appendChild(label);
  bar.appendChild(mk("›", "Next move", ply >= max, () => stepReplay(1)));
  bar.appendChild(mk("⏭", "Latest position", ply >= max, () => setReplay(max)));
  return bar;
}

async function act(action) {
  try {
    await sdk.request(action, { gameId: state.gameId });
    loadGame(false); // the event also refreshes; this is the fast path
  } catch (e) {
    toast(errText(e));
    loadGame(false);
  }
}

function playerStrip(g, color, tally, live) {
  const person = color === "w" ? g.white : g.black;
  const active = live && g.status === "active" && g.turn === color;
  const strip = el("div", "player-strip" + (active ? " active" : ""));
  strip.appendChild(el("span", "clock-dot"));
  strip.appendChild(avatarEl(person, 30));
  const name = el("div", "name");
  name.appendChild(document.createTextNode(person?.name || "Waiting…"));
  if (g.isPlayer && g.myColor === color) {
    name.appendChild(el("span", "badge", "YOU"));
  }
  const box = el("div");
  box.style.flex = "1";
  box.appendChild(name);
  // Captured pieces are the OPPONENT's colour — they are the pieces this player took.
  const takenTypes = color === "w" ? tally.byWhite : tally.byBlack;
  const takenColor = color === "w" ? "b" : "w";
  const captured = el("div", "captured");
  for (const t of takenTypes) captured.appendChild(pieceSvg(t, takenColor));
  captured.setAttribute("aria-label", takenTypes.length === 0 ? "no pieces captured" : `${String(takenTypes.length)} pieces captured`);
  box.appendChild(captured);
  strip.appendChild(box);
  return strip;
}

function resultBanner(g) {
  const banner = el("div", "result-banner");
  let head;
  if (g.result === "draw") head = "½ – ½  Draw";
  else if (g.myColor && g.result === (g.myColor === "w" ? "white" : "black")) head = "🏆 You won!";
  else if (g.myColor) head = "You lost";
  else head = (g.result === "white" ? "White" : "Black") + " won";
  banner.appendChild(el("div", null, head));
  banner.appendChild(el("div", "sub", "by " + (g.resultReason || "—")));

  // Rating movement (server stamps deltas at finish; null = unrated).
  const ratings = el("div", "banner-ratings");
  if (g.whiteRatingDelta == null && g.blackRatingDelta == null) {
    ratings.appendChild(el("span", "badge", "UNRATED"));
  } else if (g.myColor) {
    const d = g.myRatingDelta ?? 0;
    ratings.appendChild(
      el("span", "delta " + (d >= 0 ? "up" : "down"), `ELO ${d >= 0 ? "+" : ""}${d}`),
    );
  } else {
    const dw = g.whiteRatingDelta ?? 0;
    const db = g.blackRatingDelta ?? 0;
    ratings.appendChild(el("span", "delta " + (dw >= 0 ? "up" : "down"), `White ${dw >= 0 ? "+" : ""}${dw}`));
    ratings.appendChild(el("span", "delta " + (db >= 0 ? "up" : "down"), `Black ${db >= 0 ? "+" : ""}${db}`));
  }
  banner.appendChild(ratings);

  const again = el(
    "button",
    "btn primary sm",
    g.tournamentId ? "⚔ Back to tournament" : "＋ New game",
  );
  again.style.marginTop = "0.6rem";
  again.onclick = () => {
    if (g.tournamentId) {
      showTournaments(g.tournamentId);
    } else {
      showLobby();
      openNewGameModal();
    }
  };
  banner.appendChild(again);
  return banner;
}

function moveList(moves) {
  const wrap = el("div", "moves");
  const table = el("table");
  const shown = shownPly();
  for (let i = 0; i < moves.length; i += 2) {
    const tr = el("tr");
    tr.appendChild(el("td", "no", String(i / 2 + 1) + "."));
    for (const j of [i, i + 1]) {
      const m = moves[j];
      const td = el("td", "san", m?.san || "");
      if (m) {
        td.classList.add("clickable");
        if (m.ply === shown) td.classList.add("current");
        td.onclick = () => setReplay(m.ply);
      }
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  wrap.appendChild(table);
  // keep the newest (or currently shown) move in view
  requestAnimationFrame(() => {
    const cur = wrap.querySelector(".current");
    if (cur && state.replayPly != null) cur.scrollIntoView({ block: "nearest" });
    else wrap.scrollTop = wrap.scrollHeight;
  });
  return wrap;
}

/**
 * Optimistic move: apply to the local mirror and render immediately, then
 * confirm with the server. On rejection (or a stale race) the authoritative
 * state is refetched and the board snaps back.
 */
async function sendMove(from, to, promotion) {
  if (state.pending) return;
  const chess = state.chess;
  let mv;
  try {
    mv = chess.move({ from, to, promotion });
  } catch {
    return;
  }
  if (!mv) return;

  state.pending = true;
  boardApi?.clearSelection();

  const g = state.game;
  g.fen = chess.fen();
  g.turn = chess.turn();
  g.inCheck = chess.inCheck();
  g.lastFrom = mv.from;
  g.lastTo = mv.to;
  g.drawOfferBy = null;
  g.myTurn = false;
  state.moves.push({
    ply: state.moves.length + 1,
    color: mv.color,
    san: mv.san,
    uci: mv.from + mv.to + (mv.promotion ?? ""),
    fenAfter: chess.fen(),
  });
  renderBoard();

  try {
    const res = await sdk.request("makeMove", { gameId: state.gameId, from, to, promotion });
    state.pending = false;
    if (res?.game && state.gameId === res.game.id) {
      state.game = res.game;
      if (res.game.status !== "active") {
        // Terminal move — pull the full authoritative record (deltas, reason).
        loadGame(false);
      } else if (state.view === "board") {
        renderBoard();
      }
    }
  } catch (e) {
    state.pending = false;
    // STALE_MOVE = someone/something got there first; just resync silently.
    if (!String(errText(e)).includes("STALE_MOVE")) toast(errText(e));
    loadGame(false);
  }
}

// Promotion chooser. Resolves the picked piece, or null if cancelled. The
// board awaits this before completing the move, so cancelling just leaves the
// current position untouched (the board clears its own selection).
function pickPromotion(color, cb) {
  const overlay = el("div", "overlay");
  let done = false;
  const finish = (choice) => {
    if (done) return;
    done = true;
    overlay.remove();
    cb(choice);
  };
  const modal = el("div", "modal");
  modal.appendChild(el("h2", null, "Promote to"));
  const row = el("div", "promo");
  ["q", "r", "b", "n"].forEach((t) => {
    const c = el("div", "choice");
    const gl = el("span", "glyph " + color);
    gl.classList.add("piece", color);
    gl.appendChild(pieceSvg(t, color));
    gl.setAttribute("aria-label", PIECE_NAME[t]);
    c.appendChild(gl);
    c.onclick = () => finish(t);
    row.appendChild(c);
  });
  modal.appendChild(row);
  const actions = el("div", "modal-actions");
  const cancel = el("button", "btn ghost", "Cancel");
  cancel.onclick = () => finish(null);
  actions.appendChild(cancel);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) finish(null);
  });
  document.body.appendChild(overlay);
}

// ===========================================================================
// TOURNAMENTS
// ===========================================================================

function showTournaments(detailId) {
  state.view = "tournaments";
  state.gameId = null;
  state.tSelectedId = detailId ?? null;
  state.tCreating = false;
  clearSubs();
  renderShell();
  scrollEl().appendChild(spinnerView());
  tourneySub = sdk.subscribe("chess.tournaments", () => {
    if (state.view === "tournaments") renderTournaments();
  });
  renderTournaments();
}

async function renderTournaments() {
  if (state.tSelectedId) await renderTournamentDetail();
  else await renderTournamentList();
}

async function renderTournamentList() {
  const gen = ++tourneyGen;
  let data;
  try {
    data = await sdk.request("tournament.list", {});
  } catch (e) {
    if (gen !== tourneyGen || state.view !== "tournaments") return;
    const scroll = scrollEl();
    if (scroll) {
      scroll.innerHTML = "";
      const view = el("div", "view");
      view.appendChild(errorState(errText(e), "Retry", () => renderTournaments()));
      scroll.appendChild(view);
    }
    return;
  }
  if (gen !== tourneyGen || state.view !== "tournaments" || state.tSelectedId) return;

  const scroll = scrollEl();
  if (!scroll) return;
  scroll.innerHTML = "";
  const view = el("div", "view");

  const head = el("div", "t-head");
  head.appendChild(el("div", "section-title", "Tournaments"));
  const add = el("button", "btn primary sm", state.tCreating ? "Close" : "＋ New tournament");
  add.onclick = () => {
    state.tCreating = !state.tCreating;
    renderTournaments();
  };
  head.appendChild(add);
  view.appendChild(head);

  if (state.tCreating) view.appendChild(tournamentCreateForm());

  const active = data.tournaments.filter((t) => t.status !== "finished");
  const finished = data.tournaments.filter((t) => t.status === "finished");

  view.appendChild(el("div", "section-title", "Open & active"));
  if (active.length === 0) {
    view.appendChild(
      el("div", "empty", "No active tournaments. Create one and invite the server to compete."),
    );
  } else {
    const list = el("div", "cards");
    active.forEach((t) => list.appendChild(tournamentCard(t)));
    view.appendChild(list);
  }

  if (finished.length > 0) {
    view.appendChild(el("div", "section-title", "Past champions"));
    const list = el("div", "cards");
    finished.forEach((t) => list.appendChild(tournamentCard(t)));
    view.appendChild(list);
  }

  scroll.appendChild(view);
}

const T_STATUS = {
  registration: "Registration open",
  in_progress: "In progress",
  finished: "Finished",
};

function tournamentCard(t) {
  const card = el("div", "card");
  card.appendChild(avatarEl(t.status === "finished" ? t.champion : t.creator));

  const players = el("div", "players");
  const vs = el("div", "vs");
  vs.appendChild(el("span", null, t.name));
  players.appendChild(vs);

  const meta = el("div", "meta");
  meta.appendChild(el("span", "badge t-" + t.status, T_STATUS[t.status] || t.status));
  meta.appendChild(el("span", null, `${t.entrantCount}/${t.bracketSize} players`));
  meta.appendChild(
    el(
      "span",
      null,
      t.status === "finished"
        ? `Champion: ${t.champion?.name ?? "Player"}`
        : `by ${t.creator?.name ?? "Player"}`,
    ),
  );
  players.appendChild(meta);
  card.appendChild(players);

  card.addEventListener("click", () => {
    state.tSelectedId = t.id;
    renderTournaments();
  });
  return card;
}

function tournamentCreateForm() {
  const form = el("div", "t-create");
  form.appendChild(el("h2", null, "Create a tournament"));
  form.appendChild(
    el(
      "p",
      "hint",
      "You become the organizer and first entrant. Start the bracket once at least two players have joined. Games are untimed.",
    ),
  );

  const name = el("input", "input");
  name.type = "text";
  name.maxLength = 50;
  name.placeholder = "Friday Night Chess";

  const size = el("select", "input");
  [
    ["4", "4 players"],
    ["8", "8 players"],
    ["16", "16 players"],
  ].forEach(([v, label]) => {
    const o = el("option", null, label);
    o.value = v;
    if (v === "8") o.selected = true;
    size.appendChild(o);
  });

  const seeding = el("select", "input");
  [
    ["elo", "Seed by ELO"],
    ["random", "Random seeding"],
  ].forEach(([v, label]) => {
    const o = el("option", null, label);
    o.value = v;
    seeding.appendChild(o);
  });

  const grid = el("div", "t-form-grid");
  const field = (label, input, wide) => {
    const f = el("label", "field" + (wide ? " wide" : ""));
    f.appendChild(el("span", "f-label", label));
    f.appendChild(input);
    return f;
  };
  grid.appendChild(field("Name", name, true));
  grid.appendChild(field("Bracket", size));
  grid.appendChild(field("Seeding", seeding));
  form.appendChild(grid);

  const actions = el("div", "modal-actions");
  const create = el("button", "btn primary", "Create tournament");
  create.onclick = async () => {
    create.disabled = true;
    try {
      const res = await sdk.request("tournament.create", {
        name: name.value,
        bracketSize: Number(size.value),
        seeding: seeding.value,
      });
      state.tCreating = false;
      state.tSelectedId = res.id;
      renderTournaments();
    } catch (e) {
      create.disabled = false;
      toast(errText(e));
    }
  };
  actions.appendChild(create);
  form.appendChild(actions);
  return form;
}

function roundName(round, totalRounds) {
  const remaining = totalRounds - round;
  if (remaining === 0) return "Final";
  if (remaining === 1) return "Semifinals";
  if (remaining === 2) return "Quarterfinals";
  return `Round ${round}`;
}

async function renderTournamentDetail() {
  const gen = ++tourneyGen;
  const id = state.tSelectedId;
  let data;
  try {
    data = await sdk.request("tournament.get", { tournamentId: id });
  } catch (e) {
    if (gen !== tourneyGen || state.view !== "tournaments") return;
    toast(errText(e));
    state.tSelectedId = null;
    renderTournaments();
    return;
  }
  if (gen !== tourneyGen || state.view !== "tournaments" || state.tSelectedId !== id) return;

  const scroll = scrollEl();
  if (!scroll) return;
  scroll.innerHTML = "";
  const view = el("div", "view");

  const head = el("div", "t-head");
  const back = el("button", "btn ghost sm", "‹ All tournaments");
  back.onclick = () => {
    state.tSelectedId = null;
    renderTournaments();
  };
  head.appendChild(back);
  view.appendChild(head);

  const title = el("div", "t-title-row");
  title.appendChild(el("h2", "t-name", data.name));
  title.appendChild(el("span", "badge t-" + data.status, T_STATUS[data.status] || data.status));
  view.appendChild(title);

  const meta = el("div", "t-meta");
  meta.appendChild(el("span", null, `${data.bracketSize}-player bracket`));
  meta.appendChild(el("span", null, data.seeding === "elo" ? "ELO seeded" : "Randomly seeded"));
  meta.appendChild(el("span", null, "Untimed games"));
  meta.appendChild(el("span", null, `by ${data.creator?.name ?? "Player"}`));
  view.appendChild(meta);

  const req = async (action, params) => {
    try {
      await sdk.request(action, params);
      renderTournaments();
    } catch (e) {
      toast(errText(e));
      renderTournaments();
    }
  };

  if (data.status === "registration") {
    const hero = el("div", "t-hero");
    const info = el("div");
    info.appendChild(el("div", "t-hero-title", `${data.entries.length} of ${data.bracketSize} players`));
    info.appendChild(
      el("div", "hint", "The organizer can start once at least two players have joined."),
    );
    hero.appendChild(info);

    const actions = el("div", "controls");
    if (data.isEntered && !data.isCreator) {
      const leave = el("button", "btn ghost sm", "Leave");
      leave.onclick = async () => {
        const ok = await confirmDialog({
          title: "Leave tournament",
          message: "Leave this tournament before it starts?",
          confirmLabel: "Leave",
          danger: true,
        });
        if (ok) req("tournament.leave", { tournamentId: data.id });
      };
      actions.appendChild(leave);
    } else if (!data.isEntered && data.entries.length < data.bracketSize) {
      const join = el("button", "btn primary sm", "Join tournament");
      join.onclick = () => req("tournament.join", { tournamentId: data.id });
      actions.appendChild(join);
    }
    if (data.isCreator) {
      const cancel = el("button", "btn danger sm", "Cancel");
      cancel.onclick = async () => {
        const ok = await confirmDialog({
          title: "Cancel tournament",
          message: "Cancel this tournament and close registration?",
          confirmLabel: "Cancel tournament",
          danger: true,
        });
        if (ok) {
          try {
            await sdk.request("tournament.cancel", { tournamentId: data.id });
            state.tSelectedId = null;
          } catch (e) {
            toast(errText(e));
          }
          renderTournaments();
        }
      };
      const start = el("button", "btn primary sm", "Start bracket");
      start.disabled = data.entries.length < 2;
      start.onclick = async () => {
        const ok = await confirmDialog({
          title: "Start tournament",
          message: `Lock ${data.entries.length} entrants and generate the bracket?`,
          confirmLabel: "Start",
        });
        if (ok) req("tournament.start", { tournamentId: data.id });
      };
      actions.append(cancel, start);
    }
    hero.appendChild(actions);
    view.appendChild(hero);

    view.appendChild(el("div", "section-title", "Entrants"));
    if (data.entries.length === 0) {
      view.appendChild(el("div", "empty", "Nobody has joined yet."));
    } else {
      const grid = el("div", "entrants");
      data.entries.forEach((entry) => {
        const card = el("div", "entrant");
        card.appendChild(avatarEl(entry, 28));
        card.appendChild(el("span", "entrant-name", entry.name));
        if (entry.seed) card.appendChild(el("span", "badge", "#" + entry.seed));
        grid.appendChild(card);
      });
      view.appendChild(grid);
    }
  } else {
    if (data.champion) {
      const hero = el("div", "t-hero champion");
      hero.appendChild(el("span", "crown", "👑"));
      hero.appendChild(avatarEl(data.champion, 44));
      const info = el("div");
      info.appendChild(el("div", "t-hero-title", data.champion.name));
      info.appendChild(el("div", "hint", "Tournament champion"));
      hero.appendChild(info);
      view.appendChild(hero);
    }
    view.appendChild(bracketEl(data));
  }

  scroll.appendChild(view);
}

function bracketEl(data) {
  const totalRounds = Math.log2(data.bracketSize);
  const scrollBox = el("div", "bracket-scroll");
  const bracket = el("div", "bracket");

  for (let round = 1; round <= totalRounds; round++) {
    const matches = data.matches.filter((m) => m.round === round);
    const col = el("div", "round");
    col.appendChild(el("div", "round-title", roundName(round, totalRounds)));
    const list = el("div", "round-matches");
    matches.forEach((m) => list.appendChild(matchCard(m, data)));
    col.appendChild(list);
    bracket.appendChild(col);
  }
  scrollBox.appendChild(bracket);
  return scrollBox;
}

function matchCard(m, data) {
  const live = m.status === "active" && m.gameId;
  const card = el("div", "match" + (live ? " live" : ""));

  const playerLine = (p) => {
    const row = el("div", "m-player" + (p && m.winnerId === p.id ? " winner" : "") + (p ? "" : " empty"));
    if (!p) {
      row.appendChild(el("span", null, "TBD"));
      return row;
    }
    row.appendChild(avatarEl(p, 22));
    row.appendChild(el("span", "m-name", p.name));
    if (m.winnerId === p.id) row.appendChild(el("span", "m-win", "✓"));
    // Organizer escape hatch: award a walkover against an AWOL player.
    if (data.isCreator && m.status !== "finished" && m.player1 && m.player2) {
      const ff = el("button", "m-forfeit", "⚑");
      ff.title = `Forfeit ${p.name} (awards the win to the opponent)`;
      ff.onclick = async (e) => {
        e.stopPropagation();
        const ok = await confirmDialog({
          title: "Award forfeit",
          message: `Forfeit ${p.name}? Their opponent advances.`,
          confirmLabel: "Forfeit",
          danger: true,
        });
        if (ok) {
          try {
            await sdk.request("tournament.forfeit", { matchId: m.id, userId: p.id });
          } catch (err) {
            toast(errText(err));
          }
          renderTournaments();
        }
      };
      row.appendChild(ff);
    }
    return row;
  };

  card.appendChild(playerLine(m.player1));
  card.appendChild(playerLine(m.player2));
  if (live) {
    card.appendChild(el("div", "m-action", "● Open match"));
    card.classList.add("clickable");
    card.addEventListener("click", () => openGame(m.gameId));
  }
  if (m.replayCount > 0) {
    card.appendChild(el("div", "m-replay", `Drawn ${m.replayCount}× — replaying`));
  }
  return card;
}

// ===========================================================================
// LEADERBOARD (opened in the right sidebar rail, or as a fallback modal)
// ===========================================================================

function openLeaderboard() {
  try {
    if (sdk.platform?.rail?.open) {
      sdk.platform.rail.open({ itemId: "leaderboard", title: "Chess Leaderboard" });
      return;
    }
  } catch {
    /* fall through */
  }
  try {
    if (sdk.platform?.modal?.open) {
      sdk.platform.modal.open({ itemId: "leaderboard", title: "Chess Leaderboard", size: "md" });
      return;
    }
  } catch {
    /* fall through */
  }
  toast("Leaderboard opens in the right sidebar.", "info");
}

async function runLeaderboard() {
  app.innerHTML = "";
  const scroll = el("div", "scroll");
  app.appendChild(scroll);
  scroll.appendChild(el("div", "spin"));

  let gen = 0;
  const render = async () => {
    const my = ++gen;
    let data;
    try {
      data = await sdk.request("getLeaderboard", {});
    } catch (e) {
      if (my !== gen) return;
      scroll.innerHTML = "";
      scroll.appendChild(errorState(errText(e), "Retry", () => render()));
      return;
    }
    if (my !== gen) return; // an out-of-order response must not clobber a newer one
    scroll.innerHTML = "";
    const lb = el("div", "lb");
    const h = el("h1");
    h.append(el("span", null, "🏆"), document.createTextNode("Leaderboard"));
    lb.appendChild(h);

    if (!data.entries.length) {
      lb.appendChild(el("div", "empty", "No rated games yet. Finish a game to appear here."));
    } else {
      data.entries.forEach((row) => {
        const r = el("div", "lb-row" + (row.isMe ? " me" : ""));
        const rank = el("div", "lb-rank" + (row.rank <= 3 ? " top" + row.rank : ""), String(row.rank));
        r.appendChild(rank);
        r.appendChild(avatarEl({ id: row.userId, name: row.name, avatarUrl: row.avatarUrl }, 28));
        const nameRow = el("div", "lb-name-row");
        nameRow.appendChild(el("span", "lb-name", row.name));
        nameRow.appendChild(el("i", "presence " + (row.isOnline ? "on" : "off")));
        const rec = el("div", "lb-record");
        const w = el("b", null, String(row.wins));
        rec.append(w, document.createTextNode(`–${row.losses}–${row.draws}`));
        const box = el("div");
        box.style.flex = "1";
        box.style.minWidth = "0";
        box.append(nameRow, rec);
        r.appendChild(box);
        r.appendChild(el("div", "lb-rating", String(row.rating)));
        r.addEventListener("click", () =>
          showUserCard({ id: row.userId, name: row.name, avatarUrl: row.avatarUrl }),
        );
        lb.appendChild(r);
      });
    }
    scroll.appendChild(lb);
  };

  await render();
  // Ratings only change when a game finishes — chess.leaderboard covers it.
  sdk.subscribe("chess.leaderboard", () => render());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) render();
  });
}
