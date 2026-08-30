// The piece set — one definition, used by the board, the captured tally and the
// promotion picker.
//
// WHY SVG AND NOT UNICODE. The pieces were `♚♛♜♝♞♟` rendered as text, which meant the
// SHAPES came from whatever font each platform resolved those codepoints to. Windows,
// iOS and Android each pick a different one, and some render them as colour emoji —
// ignoring the CSS colour entirely, which is why mobile never matched the desktop. White
// pieces were made purely with `-webkit-text-stroke`, a non-standard property that mobile
// Safari draws inconsistently, so white was the worst affected. Inline SVG removes both
// dependencies: identical geometry everywhere, no font resolution, no stroke hack.
//
// WHY <symbol> + <use>. Each geometry is defined ONCE in a hidden sprite and referenced
// by every instance — 32 board pieces plus every captured-tally entry share six shapes
// instead of duplicating path data per piece. Moving a piece stays a CSS transform on the
// wrapper; promotion is one attribute swap.
//
// WHY COLOUR RIDES CUSTOM PROPERTIES. `<use>` clones the symbol into a SHADOW TREE, and
// descendant selectors (`.piece.w path { fill: … }`) cannot cross that boundary — they
// silently do nothing, leaving every piece the default black with no outline. Inherited
// properties DO cross it, so fills and strokes read `var(--pc-fill)` / `var(--pc-line)`
// set on the wrapper. This is the single most breakable thing in this file.
//
// The set is drawn so the silhouettes separate at ~28px, which is where a phone renders
// them: the rook is the only flat top, the knight the only asymmetric piece, the queen the
// only one with negative space in its crown, and the king the only one with a contrast
// band. Original geometry — deliberately not Cburnett, whose CC-BY-SA share-alike would
// not sit with this plugin's MIT licence.

const SPRITE_ID = "chess-piece-sprite";

const SPRITE = `
<svg id="${SPRITE_ID}" width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false">
  <defs>
    <symbol id="cp-k" viewBox="0 0 48 48">
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M21.2 1.2h5.6v5h5v5.6h-5v5h-5.6v-5h-5V6.2h5z"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M24 12.5c-6.8 0-11 4.4-11 10 0 3.2 1.5 6.1 3.7 8h14.6c2.2-1.9 3.7-4.8 3.7-8 0-5.6-4.2-10-11-10z"/>
      <path fill="var(--pc-ink)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M16.4 30.5h15.2l1.5 4-1 3.5H15.9l-1-3.5z"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M14.5 39h19l2.5 5h-24z"/>
    </symbol>
    <symbol id="cp-q" viewBox="0 0 48 48">
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M11.5 23L14 7.5l4.9 10.5L24 4l5.1 14L34 7.5 36.5 23z"/>
      <circle fill="var(--pc-ink)" cx="14" cy="6" r="2.4"/>
      <circle fill="var(--pc-ink)" cx="24" cy="3" r="2.4"/>
      <circle fill="var(--pc-ink)" cx="34" cy="6" r="2.4"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M13.5 24.5h21l1.4 5-1.2 4.5H13.3l-1.2-4.5z"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M14.5 39h19l2.5 5h-24z"/>
    </symbol>
    <symbol id="cp-r" viewBox="0 0 48 48">
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M13 9h5v5h3V9h6v5h3V9h5v10l-3 3v11l3 3v6H13v-6l3-3V22l-3-3z"/>
    </symbol>
    <symbol id="cp-b" viewBox="0 0 48 48">
      <circle fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" cx="24" cy="6.5" r="2.7"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M24 9.5c4.7 5.6 7.3 11.3 7.3 16.6 0 3.7-2.7 6.4-7.3 6.4s-7.3-2.7-7.3-6.4c0-5.3 2.6-11 7.3-16.6z"/>
      <path fill="var(--pc-ink)" d="M20.1 14.6l2.8-2.8 8.9 8.9-2.8 2.8z"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M15.5 33.5h17l1 4.5H14.5z"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M14.5 39h19l2.5 5h-24z"/>
    </symbol>
    <symbol id="cp-n" viewBox="0 0 48 48">
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M29.5 5C26 4 20.5 8.5 18.5 13.5L16.5 18.5 11 20.5 13.5 25 20.5 22.5C17.5 24 15 26 15 30V34.5H35.5V30C36.5 22 34.5 15.5 30.5 12.5z"/>
      <circle fill="var(--pc-ink)" cx="27" cy="14" r="1.8"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M15.5 34.5h17l1 4H14.5z"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M14.5 39h19l2.5 5h-24z"/>
    </symbol>
    <symbol id="cp-p" viewBox="0 0 48 48">
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M24 11a6.2 6.2 0 0 1 3.7 11.1c2.7 2 4.4 5 4.8 8.7H15.5c.4-3.7 2.1-6.7 4.8-8.7A6.2 6.2 0 0 1 24 11z"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M16.5 32.5h15l1.2 5.5H15.3z"/>
      <path fill="var(--pc-fill)" stroke="var(--pc-line)" stroke-width="1.7" stroke-linejoin="round"
            d="M15.5 39h17l2 5h-21z"/>
    </symbol>
  </defs>
</svg>`;

/** Inject the sprite once. Idempotent — the leaderboard surface and the panel are separate
 *  documents, and within one document every later call is a no-op. */
export function installPieceSprite() {
  if (document.getElementById(SPRITE_ID)) return;
  const host = document.createElement("div");
  host.innerHTML = SPRITE;
  const svg = host.firstElementChild;
  if (svg) document.body.appendChild(svg);
}

/** An `<svg>` referencing one piece symbol. Sized by CSS, never by attributes. */
export function pieceSvg(type, color) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 48 48");
  svg.setAttribute("class", `pc ${color}`);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#cp-${type}`);
  svg.appendChild(use);
  return svg;
}

/** Repoint an existing piece at a different symbol — promotion, without rebuilding the
 *  node the board is animating. */
export function setPieceType(svg, type) {
  const use = svg.querySelector("use");
  if (use) use.setAttribute("href", `#cp-${type}`);
}

/** Accessible name for a piece, so the board is not a wall of unlabelled graphics. */
export const PIECE_NAME = {
  k: "king",
  q: "queen",
  r: "rook",
  b: "bishop",
  n: "knight",
  p: "pawn",
};
