// Persistent board renderer.
//
// Built once per game view: 64 stable square nodes, a highlight layer, and an
// absolutely-positioned piece layer whose nodes move via CSS transforms — so
// moves slide, captures fade, and nothing re-renders wholesale. This replaces
// the old innerHTML-rebuild board that flickered on every update.
//
// The vendored chess.js is used here for UX only (legal-move dots, promotion
// detection); the backend re-validates every move.

import { Chess } from "./vendor/chess.js?v=1.0.5";
import { PIECE_NAME, pieceSvg, setPieceType } from "./pieces.js?v=1.0.5";

const FILES = "abcdefgh";
const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

function squareName(file, rank) {
  return FILES[file] + (rank + 1); // rank 0-based internally
}

/**
 * opts:
 *   orientation      "w" | "b"
 *   myColor()        → "w" | "b" | null
 *   canMove()        → bool (may this viewer move right now?)
 *   onMove(from,to,promotion?)   called when a legal move is completed
 *   requestPromotion(color) → Promise<"q"|"r"|"b"|"n"|null>  (optional)
 */
export function createBoard(root, opts) {
  let orientation = opts.orientation ?? "w";
  let fen = null;
  let pieces = new Map(); // square → { el, color, type }
  let selected = null; // square with an active selection
  let legal = []; // verbose moves for the selection
  let awaitingPromo = false;

  root.classList.add("board");
  root.innerHTML = `
    <div class="board-squares"></div>
    <div class="board-hl"></div>
    <div class="board-pieces"></div>
    <div class="board-coords"></div>`;
  const squaresEl = root.querySelector(".board-squares");
  const hlEl = root.querySelector(".board-hl");
  const piecesEl = root.querySelector(".board-pieces");
  const coordsEl = root.querySelector(".board-coords");

  // Named highlight nodes, reused forever.
  const hl = {};
  for (const name of ["from", "to", "selected", "check"]) {
    const node = document.createElement("div");
    node.className = `hl hl-${name} hidden`;
    hlEl.appendChild(node);
    hl[name] = node;
  }
  const dotPool = [];

  function displayXY(square) {
    const file = FILES.indexOf(square[0]);
    const rank = Number(square[1]) - 1;
    return orientation === "w"
      ? { x: file, y: 7 - rank }
      : { x: 7 - file, y: rank };
  }

  function place(node, square) {
    const { x, y } = displayXY(square);
    node.style.transform = `translate(${x * 100}%, ${y * 100}%)`;
  }

  function buildStatic() {
    squaresEl.innerHTML = "";
    coordsEl.innerHTML = "";
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const file = orientation === "w" ? col : 7 - col;
        const rank = orientation === "w" ? 7 - row : row;
        const sq = document.createElement("div");
        sq.className = `sq ${(file + rank) % 2 === 0 ? "sq-dark" : "sq-light"}`;
        sq.dataset.square = squareName(file, rank);
        squaresEl.appendChild(sq);
      }
    }
    // Rank numbers down the left edge, file letters along the bottom.
    for (let row = 0; row < 8; row++) {
      const rank = orientation === "w" ? 8 - row : row + 1;
      const span = document.createElement("span");
      span.className = `coord coord-rank ${(rank + (orientation === "w" ? 0 : 1)) % 2 ? "on-light" : "on-dark"}`;
      span.style.top = `${row * 12.5}%`;
      span.textContent = rank;
      coordsEl.appendChild(span);
    }
    for (let col = 0; col < 8; col++) {
      const file = orientation === "w" ? col : 7 - col;
      const span = document.createElement("span");
      span.className = `coord coord-file ${(file + (orientation === "w" ? 1 : 0)) % 2 ? "on-dark" : "on-light"}`;
      span.style.left = `${col * 12.5}%`;
      span.textContent = FILES[file];
      coordsEl.appendChild(span);
    }
  }

  function makePieceEl(color, type) {
    // The SPAN stays the positioned/animated element — the board moves it with a CSS
    // transform — and the SVG rides inside it. Swapping the artwork must not disturb
    // whatever transform is mid-flight.
    const node = document.createElement("span");
    node.className = `piece ${color}`;
    node.setAttribute("role", "img");
    node.setAttribute("aria-label", `${color === "w" ? "white" : "black"} ${PIECE_NAME[type]}`);
    node.appendChild(pieceSvg(type, color));
    return node;
  }

  function findKing(chess, color) {
    for (const row of chess.board()) {
      for (const cell of row) {
        if (cell && cell.type === "k" && cell.color === color) return cell.square;
      }
    }
    return null;
  }

  /**
   * Render a position. meta: { lastFrom, lastTo, inCheck, animate=true }.
   * Diffs against the current piece map so only changed pieces move.
   */
  function setPosition(newFen, meta = {}) {
    let chess;
    try {
      chess = new Chess(newFen);
    } catch {
      return;
    }
    fen = newFen;
    const animate = meta.animate !== false;

    const next = new Map();
    for (const row of chess.board()) {
      for (const cell of row) {
        if (cell) next.set(cell.square, { color: cell.color, type: cell.type });
      }
    }

    const stale = []; // [square, entry] no longer correct
    for (const [square, p] of pieces) {
      const want = next.get(square);
      if (want && want.color === p.color && want.type === p.type) {
        next.delete(square); // unchanged — leave the node exactly where it is
      } else {
        stale.push([square, p]);
        pieces.delete(square);
      }
    }

    piecesEl.classList.toggle("no-anim", !animate);

    // Prefer the server-reported move for exact matching, then pair the rest
    // (castling rook, review steps) by color+type, nearest first.
    const matchMove = (fromSq, toSq) => {
      const idx = stale.findIndex(([s]) => s === fromSq);
      const want = next.get(toSq);
      if (idx === -1 || !want) return false;
      const [, p] = stale[idx];
      if (p.color !== want.color) return false;
      stale.splice(idx, 1);
      next.delete(toSq);
      if (p.type !== want.type) {
        // Promotion: repoint the <use> mid-slide. Rebuilding the node would restart the
        // transition and the piece would jump.
        const svg = p.el.querySelector("svg");
        if (svg) setPieceType(svg, want.type, p.color);
        p.el.setAttribute("aria-label", `${p.color === "w" ? "white" : "black"} ${PIECE_NAME[want.type]}`);
        p.type = want.type;
      }
      pieces.set(toSq, p);
      place(p.el, toSq);
      return true;
    };
    if (meta.lastFrom && meta.lastTo) matchMove(meta.lastFrom, meta.lastTo);
    let matched = true;
    while (matched) {
      matched = false;
      for (const [fromSq, p] of [...stale]) {
        let best = null;
        for (const [toSq, want] of next) {
          if (want.color !== p.color || want.type !== p.type) continue;
          const d =
            Math.abs(FILES.indexOf(toSq[0]) - FILES.indexOf(fromSq[0])) +
            Math.abs(Number(toSq[1]) - Number(fromSq[1]));
          if (!best || d < best.d) best = { toSq, d };
        }
        if (best) {
          matchMove(fromSq, best.toSq);
          matched = true;
        }
      }
    }

    // Whatever is left: removals (captures) and additions.
    for (const [, p] of stale) {
      const node = p.el;
      if (animate) {
        node.classList.add("piece-captured");
        setTimeout(() => node.remove(), 220);
      } else {
        node.remove();
      }
    }
    for (const [square, want] of next) {
      const node = makePieceEl(want.color, want.type);
      if (animate) node.classList.add("piece-appear");
      place(node, square);
      piecesEl.appendChild(node);
      pieces.set(square, { el: node, color: want.color, type: want.type });
      if (animate) setTimeout(() => node.classList.remove("piece-appear"), 240);
    }

    if (!animate) {
      // Flush the transform-without-transition so the next real move animates.
      void piecesEl.offsetWidth;
      piecesEl.classList.remove("no-anim");
    }

    setHl("from", meta.lastFrom);
    setHl("to", meta.lastTo);
    setHl("check", meta.inCheck ? findKing(chess, chess.turn()) : null);
    clearSelection();
  }

  function setHl(name, square) {
    if (!square) {
      hl[name].classList.add("hidden");
      delete hl[name].dataset.sq;
      return;
    }
    hl[name].classList.remove("hidden");
    hl[name].dataset.sq = square;
    place(hl[name], square);
  }

  function clearSelection() {
    selected = null;
    legal = [];
    hl.selected.classList.add("hidden");
    for (const d of dotPool) d.classList.add("hidden");
  }

  function select(square) {
    let chess;
    try {
      chess = new Chess(fen);
    } catch {
      return;
    }
    const moves = chess.moves({ square, verbose: true });
    if (moves.length === 0) {
      clearSelection();
      return;
    }
    selected = square;
    legal = moves;
    setHl("selected", square);
    while (dotPool.length < moves.length) {
      const d = document.createElement("div");
      d.className = "hl dot hidden";
      hlEl.appendChild(d);
      dotPool.push(d);
    }
    dotPool.forEach((d, i) => {
      if (i >= moves.length) {
        d.classList.add("hidden");
        return;
      }
      const m = moves[i];
      d.classList.remove("hidden");
      d.classList.toggle("dot-capture", m.flags.includes("c") || m.flags.includes("e"));
      place(d, m.to);
    });
  }

  function squareFromEvent(e) {
    const rect = root.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    if (x < 0 || x >= 1 || y < 0 || y >= 1) return null;
    const col = Math.floor(x * 8);
    const row = Math.floor(y * 8);
    const file = orientation === "w" ? col : 7 - col;
    const rank = orientation === "w" ? 7 - row : row;
    return squareName(file, rank);
  }

  async function tryMove(from, to) {
    const m = legal.find((x) => x.from === from && x.to === to);
    if (!m) return false;
    let promotion;
    if (m.promotion) {
      awaitingPromo = true;
      promotion = opts.requestPromotion
        ? await opts.requestPromotion(m.color)
        : "q";
      awaitingPromo = false;
      if (!promotion) {
        clearSelection();
        return true; // handled (cancelled)
      }
    }
    clearSelection();
    opts.onMove?.(from, to, promotion);
    return true;
  }

  // Single delegated click handler; the piece layer is pointer-inert (CSS).
  function onPointerDown(e) {
    if (awaitingPromo) return;
    if (e.button != null && e.button !== 0) return;
    const square = squareFromEvent(e);
    if (!square) return;
    const my = opts.myColor?.() ?? null;
    const canMove = !!my && (opts.canMove?.() ?? false);

    if (selected && square !== selected) {
      if (legal.some((m) => m.to === square)) {
        void tryMove(selected, square);
        return;
      }
      const p = pieces.get(square);
      if (canMove && p && p.color === my) {
        select(square);
        return;
      }
      clearSelection();
      return;
    }
    if (selected === square) {
      clearSelection();
      return;
    }
    const p = pieces.get(square);
    if (canMove && p && p.color === my) select(square);
  }

  root.addEventListener("pointerdown", onPointerDown);
  buildStatic();

  return {
    setPosition,
    clearSelection,
    getOrientation: () => orientation,
    setOrientation(color) {
      if (color === orientation) return;
      orientation = color;
      buildStatic();
      // Snap pieces and any visible highlights into the new orientation.
      piecesEl.classList.add("no-anim");
      for (const [square, p] of pieces) place(p.el, square);
      for (const name of Object.keys(hl)) {
        if (!hl[name].classList.contains("hidden") && hl[name].dataset.sq) {
          place(hl[name], hl[name].dataset.sq);
        }
      }
      void piecesEl.offsetWidth;
      piecesEl.classList.remove("no-anim");
      clearSelection();
    },
    destroy() {
      root.removeEventListener("pointerdown", onPointerDown);
      root.innerHTML = "";
      pieces = new Map();
    },
  };
}

export { START_FEN };
