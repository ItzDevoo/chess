// Chess plugin frontend.
//
// One HTML file plays two roles, chosen by the surface it is mounted in:
//   • the main panel  → lobby ⇄ board single-page app
//   • the "leaderboard" rail surface → server-wide ELO table
//
// chess.js runs here purely for UX (legal-move dots, promotion detection,
// slide animations, captured-piece tallies). The backend is authoritative —
// it re-validates every move — so nothing here can cheat the game state.
import { Chess } from "./vendor/chess.js";

const U = window.UncodedPlugin;
const app = document.getElementById("app");

const GLYPH = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };
const START_COUNT = { p: 8, n: 2, b: 2, r: 2, q: 1 };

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
      try {
        sdk.platform?.userCard?.show({
          userId: person.id,
          displayName: person.name,
          avatarUrl: person.avatarUrl,
        });
      } catch {
        /* userCard not available in this shell */
      }
    });
  }
  return span;
}

let toastTimer;
function toast(msg) {
  let t = document.querySelector(".toast");
  if (!t) {
    t = el("div", "toast");
    document.body.appendChild(t);
  }
  t.textContent = msg;
  requestAnimationFrame(() => t.classList.add("show"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}

function errText(e) {
  return (e && (e.message || e.reason)) || "Something went wrong.";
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
  view: "lobby", // 'lobby' | 'board'
  gameId: null,
  game: null,
  moves: [],
  selected: null,
  chess: null, // mirror position for UX only
  prevPly: 0,
};
let lobbySub = null;
let gameSub = null;

function clearSubs() {
  if (lobbySub) {
    lobbySub();
    lobbySub = null;
  }
  if (gameSub) {
    gameSub();
    gameSub = null;
  }
}

// ---------------------------------------------------------------------------
// Boot — branch on the surface we were mounted in
// ---------------------------------------------------------------------------

boot();

async function boot() {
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

  // Re-selecting the sidebar item returns to the lobby.
  sdk.onNavigate?.(() => showLobby());
  showLobby();
}

// ===========================================================================
// LOBBY
// ===========================================================================

async function showLobby() {
  state.view = "lobby";
  state.gameId = null;
  clearSubs();
  renderShell();
  await loadLobby();
  lobbySub = sdk.subscribe("chess.lobby", () => {
    if (state.view === "lobby") loadLobby();
  });
}

async function loadLobby() {
  try {
    state.lobby = await sdk.request("getLobby", {});
  } catch (e) {
    toast(errText(e));
    return;
  }
  if (state.view === "lobby") renderLobby();
}

function renderShell() {
  app.innerHTML = "";

  const bar = el("div", "topbar");
  if (state.view === "board") {
    const back = el("button", "btn ghost sm", "‹ Lobby");
    back.onclick = () => showLobby();
    bar.appendChild(back);
  }
  const title = el("h1");
  title.append(el("span", "logo", "♚"), document.createTextNode("Chess"));
  bar.appendChild(title);
  bar.appendChild(el("div", "spacer"));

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

function renderLobby() {
  const scroll = document.getElementById("scroll");
  if (!scroll) return;
  scroll.innerHTML = "";
  const view = el("div", "view");

  const lobby = state.lobby || { myGames: [], openGames: [] };

  // Your games (resume where you left off).
  view.appendChild(el("div", "section-title", "Your games"));
  if (lobby.myGames.length === 0) {
    const empty = el(
      "div",
      "empty",
      "No games in progress. Start one to challenge the server.",
    );
    view.appendChild(empty);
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

  scroll.appendChild(view);
}

function lobbyCard(g, kind) {
  const card = el("div", "card");

  const white = g.white || null;
  const black = g.black || null;
  card.appendChild(avatarEl(white || black));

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
  if (g.status === "open") {
    meta.appendChild(el("span", "badge open", "OPEN"));
    // The joiner takes whichever seat is still empty.
    meta.appendChild(el("span", null, "You'll play " + (g.white ? "Black" : "White")));
  } else if (g.status === "active") {
    if (g.myTurn) meta.appendChild(el("span", "badge turn", "YOUR TURN"));
    else meta.appendChild(el("span", "badge", "THEIR TURN"));
    if (g.inCheck) meta.appendChild(el("span", null, "Check!"));
  }
  players.appendChild(meta);
  card.appendChild(players);

  if (kind === "open") {
    const join = el("button", "btn primary sm", "Join");
    join.onclick = async (e) => {
      e.stopPropagation();
      try {
        const game = await sdk.request("joinGame", { gameId: g.id });
        openGame(game.id);
      } catch (err) {
        toast(errText(err));
      }
    };
    // creator sees a cancel button instead
    if (g.isPlayer) {
      const cancel = el("button", "btn ghost sm", "Cancel");
      cancel.onclick = async (e) => {
        e.stopPropagation();
        try {
          await sdk.request("abortGame", { gameId: g.id });
        } catch (err) {
          toast(errText(err));
        }
      };
      card.appendChild(cancel);
    } else {
      card.appendChild(join);
    }
  }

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

async function openGame(id) {
  state.view = "board";
  state.gameId = id;
  state.selected = null;
  state.prevPly = 0;
  clearSubs();
  renderShell();
  document.getElementById("scroll").appendChild(
    (() => {
      const w = el("div", "view");
      w.appendChild(el("div", "spin"));
      return w;
    })(),
  );
  await loadGame(true);
  gameSub = sdk.subscribe(`chess.game.${id}`, () => loadGame(false));
}

async function loadGame(initial) {
  try {
    const res = await sdk.request("getGame", { gameId: state.gameId });
    state.game = res.game;
    state.moves = res.moves || [];
    state.chess = new Chess(res.game.fen);
  } catch (e) {
    toast(errText(e));
    if (initial) showLobby();
    return;
  }
  if (state.view === "board") renderBoard();
}

function orientedSquares(myColor) {
  // Files a–h, ranks 8→1 for white view; reversed for black.
  const files = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const ranks = ["8", "7", "6", "5", "4", "3", "2", "1"];
  const fs = myColor === "b" ? [...files].reverse() : files;
  const rs = myColor === "b" ? [...ranks].reverse() : ranks;
  const out = [];
  for (const r of rs) for (const f of fs) out.push(f + r);
  return out;
}

function capturedTally(chess) {
  const cur = { w: {}, b: {} };
  for (const row of chess.board()) {
    for (const cell of row) {
      if (!cell || cell.type === "k") continue;
      cur[cell.color][cell.type] = (cur[cell.color][cell.type] || 0) + 1;
    }
  }
  const missing = (color) => {
    let out = "";
    for (const t of ["q", "r", "b", "n", "p"]) {
      const gone = (START_COUNT[t] || 0) - (cur[color][t] || 0);
      for (let i = 0; i < gone; i++) out += GLYPH[t];
    }
    return out;
  };
  // pieces captured BY white = black's missing pieces, and vice-versa
  return { byWhite: missing("b"), byBlack: missing("w") };
}

function renderBoard() {
  const scroll = document.getElementById("scroll");
  if (!scroll) return;
  const g = state.game;
  const chess = state.chess;
  const myColor = g.myColor; // 'w' | 'b' | null
  const viewColor = myColor || "w";
  const canMove = g.status === "active" && g.myTurn;

  scroll.innerHTML = "";
  const view = el("div", "view board-wrap");

  const tally = capturedTally(chess);

  // Opponent strip (top)
  const topIsWhite = viewColor === "b";
  view.appendChild(playerStrip(g, topIsWhite ? "w" : "b", tally));

  // Board
  const board = el("div", "board" + (canMove ? " can-move" : ""));
  const squares = orientedSquares(viewColor);

  // legal targets for the current selection
  let targets = new Map();
  if (state.selected && canMove) {
    for (const m of chess.moves({ square: state.selected, verbose: true })) {
      targets.set(m.to, m.flags.includes("c") || m.flags.includes("e"));
    }
  }

  // king in check square
  let checkSq = null;
  if (g.inCheck) {
    for (const row of chess.board()) {
      for (const cell of row) {
        if (cell && cell.type === "k" && cell.color === g.turn) checkSq = cell.square;
      }
    }
  }

  const fileIdx = { a: 0, b: 1, c: 2, d: 3, e: 4, f: 5, g: 6, h: 7 };
  squares.forEach((sq, i) => {
    const file = sq[0];
    const rank = sq[1];
    // a1 is dark: (file index + rank) even → light square.
    const isLight = (fileIdx[file] + Number(rank)) % 2 === 0;
    const cell = el("div", "square " + (isLight ? "light" : "dark"));
    cell.dataset.sq = sq;

    if (sq === g.lastFrom || sq === g.lastTo) cell.classList.add("last");
    if (sq === state.selected) cell.classList.add("sel");
    if (sq === checkSq) cell.classList.add("check");

    const piece = chess.get(sq);
    if (piece) {
      const p = el("span", "piece " + piece.color, GLYPH[piece.type]);
      if (piece.color === myColor) p.classList.add("mine");
      cell.appendChild(p);
    }

    if (targets.has(sq)) {
      if (targets.get(sq)) cell.classList.add("capture-hint");
      else cell.appendChild(el("span", "dot"));
    }

    // edge coordinate labels
    const lastRow = Math.floor(i / 8) === 7;
    const firstCol = i % 8 === 0;
    if (lastRow) cell.appendChild(el("span", "coord file", file));
    if (firstCol) cell.appendChild(el("span", "coord rank", rank));

    board.appendChild(cell);
  });

  board.addEventListener("click", onBoardClick);
  view.appendChild(board);

  // Player strip (bottom = me / white for spectators)
  view.appendChild(playerStrip(g, topIsWhite ? "b" : "w", tally));

  // Status line
  const status = el("div", "game-status");
  if (g.status === "finished") {
    view.appendChild(resultBanner(g));
  } else if (g.status === "open") {
    status.textContent = "Waiting for an opponent to join…";
    view.appendChild(status);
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
      view.appendChild(controls);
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
    view.appendChild(status);

    // Draw offer banner
    if (g.drawOfferBy && g.isPlayer) {
      const offer = el("div", "offer");
      if (g.drawOfferBy === (myColor === "w" ? g.white?.id : g.black?.id)) {
        offer.appendChild(el("span", null, "Draw offer sent"));
      } else {
        offer.appendChild(el("span", null, "Opponent offers a draw"));
        const accept = el("button", "btn primary sm", "Accept");
        accept.onclick = () => act("offerDraw");
        const decline = el("button", "btn ghost sm", "Decline");
        decline.onclick = async () => {
          try {
            await sdk.request("declineDraw", { gameId: g.id });
          } catch (e) {
            toast(errText(e));
          }
        };
        offer.append(accept, decline);
      }
      view.appendChild(offer);
    }
  }

  // Controls
  if (g.status === "active" && g.isPlayer) {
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
      if (ok) doRequest("resignGame", { gameId: g.id });
    };
    controls.append(draw, resign);
    view.appendChild(controls);
  }

  // Move list
  if (state.moves.length) view.appendChild(moveList(state.moves));

  scroll.appendChild(view);

  // Animate the most recent move (from → to) when a new ply arrived.
  const ply = state.moves.length;
  if (ply > state.prevPly && g.lastFrom && g.lastTo) {
    animateSlide(g.lastFrom, g.lastTo);
  }
  state.prevPly = ply;
}

async function act(action) {
  try {
    await sdk.request(action, { gameId: state.gameId });
  } catch (e) {
    toast(errText(e));
  }
}

async function doRequest(action, params) {
  try {
    await sdk.request(action, params);
    // state refresh arrives via the game event; also refresh immediately
    loadGame(false);
  } catch (e) {
    toast(errText(e));
  }
}

function playerStrip(g, color, tally) {
  const person = color === "w" ? g.white : g.black;
  const strip = el("div", "player-strip" + (g.status === "active" && g.turn === color ? " active" : ""));
  strip.appendChild(el("span", "clock-dot"));
  strip.appendChild(avatarEl(person, 30));
  const name = el("div", "name");
  name.appendChild(document.createTextNode(person?.name || "Waiting…"));
  if (person?.id === (g.myColor === "w" ? g.white?.id : g.black?.id) && g.isPlayer) {
    name.appendChild(el("span", "badge", "YOU"));
  }
  const box = el("div");
  box.style.flex = "1";
  box.appendChild(name);
  const captured = el("div", "captured", color === "w" ? tally.byWhite : tally.byBlack);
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

  const again = el("button", "btn primary sm", "＋ New game");
  again.style.marginTop = "0.6rem";
  again.onclick = () => {
    showLobby();
    openNewGameModal();
  };
  banner.appendChild(again);
  return banner;
}

function moveList(moves) {
  const wrap = el("div", "moves");
  const table = el("table");
  for (let i = 0; i < moves.length; i += 2) {
    const tr = el("tr");
    tr.appendChild(el("td", "no", String(i / 2 + 1) + "."));
    tr.appendChild(el("td", "san", moves[i]?.san || ""));
    tr.appendChild(el("td", "san", moves[i + 1]?.san || ""));
    table.appendChild(tr);
  }
  wrap.appendChild(table);
  // keep newest move in view
  requestAnimationFrame(() => (wrap.scrollTop = wrap.scrollHeight));
  return wrap;
}

function onBoardClick(e) {
  const cell = e.target.closest(".square");
  if (!cell) return;
  const g = state.game;
  if (!(g.status === "active" && g.myTurn)) return;
  const sq = cell.dataset.sq;
  const chess = state.chess;

  // clicking a legal target completes the move
  if (state.selected) {
    const legal = chess
      .moves({ square: state.selected, verbose: true })
      .some((m) => m.to === sq);
    if (legal) {
      attemptMove(state.selected, sq);
      return;
    }
  }

  const piece = chess.get(sq);
  if (piece && piece.color === g.myColor) {
    state.selected = state.selected === sq ? null : sq;
    renderBoard();
  } else {
    if (state.selected) {
      state.selected = null;
      renderBoard();
    }
  }
}

function attemptMove(from, to) {
  const piece = state.chess.get(from);
  const isPromo =
    piece &&
    piece.type === "p" &&
    ((piece.color === "w" && to[1] === "8") || (piece.color === "b" && to[1] === "1"));
  if (isPromo) {
    promotionPicker(piece.color, (choice) => sendMove(from, to, choice));
  } else {
    sendMove(from, to);
  }
}

async function sendMove(from, to, promotion) {
  state.selected = null;
  try {
    await sdk.request("makeMove", { gameId: state.gameId, from, to, promotion });
    loadGame(false); // event will also refresh; idempotent
  } catch (e) {
    toast(errText(e));
    renderBoard();
  }
}

function promotionPicker(color, cb) {
  const overlay = el("div", "overlay");
  const modal = el("div", "modal");
  modal.appendChild(el("h2", null, "Promote to"));
  const row = el("div", "promo");
  ["q", "r", "b", "n"].forEach((t) => {
    const c = el("div", "choice");
    const gl = el("span", "glyph " + color, GLYPH[t]);
    gl.classList.add("piece", color);
    c.appendChild(gl);
    c.onclick = () => {
      overlay.remove();
      cb(t);
    };
    row.appendChild(c);
  });
  modal.appendChild(row);
  overlay.appendChild(modal);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) overlay.remove();
  });
  document.body.appendChild(overlay);
}

function animateSlide(fromSq, toSq) {
  requestAnimationFrame(() => {
    const board = app.querySelector(".board");
    if (!board) return;
    const fromEl = board.querySelector(`[data-sq="${fromSq}"]`);
    const toEl = board.querySelector(`[data-sq="${toSq}"]`);
    const piece = toEl?.querySelector(".piece");
    if (!fromEl || !toEl || !piece) return;
    const a = fromEl.getBoundingClientRect();
    const b = toEl.getBoundingClientRect();
    piece.style.setProperty("--slide-from", `translate(${a.left - b.left}px, ${a.top - b.top}px)`);
    piece.classList.add("sliding");
    piece.addEventListener(
      "animationend",
      () => {
        piece.classList.remove("sliding");
        piece.style.removeProperty("--slide-from");
      },
      { once: true },
    );
  });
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
  toast("Leaderboard opens in the right sidebar.");
}

async function runLeaderboard() {
  app.innerHTML = "";
  const scroll = el("div", "scroll");
  app.appendChild(scroll);
  scroll.appendChild(el("div", "spin"));

  const render = async () => {
    let data;
    try {
      data = await sdk.request("getLeaderboard", {});
    } catch (e) {
      scroll.innerHTML = "";
      scroll.appendChild(el("div", "empty", errText(e)));
      return;
    }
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
        const rank = el("div", "lb-rank" + (row.rank <= 3 ? " top" + row.rank : ""), "#" + row.rank);
        r.appendChild(rank);
        r.appendChild(avatarEl({ id: row.userId, name: row.name, avatarUrl: row.avatarUrl }, 28));
        const name = el("div", "lb-name", row.name);
        const rec = el(
          "div",
          "lb-record",
          `${row.wins}W · ${row.losses}L · ${row.draws}D`,
        );
        const box = el("div");
        box.style.flex = "1";
        box.style.minWidth = "0";
        box.append(name, rec);
        r.appendChild(box);
        r.appendChild(el("div", "lb-rating", String(row.rating)));
        lb.appendChild(r);
      });
    }
    scroll.appendChild(lb);
  };

  await render();
  sdk.subscribe("chess.leaderboard", () => render());
  sdk.subscribe("chess.lobby", () => render());
}
