/* The guided first game: a short, fixed game against Rusty that teaches by doing.
 *
 * It runs on the real engine with a stacked deck. Each of your turns has one card to play and
 * Rusty's moves are written down here, so it always goes the same way: build, turn a card, fix a
 * leak, spring one, use a wrench, win. The page shows the words and marks the card and the spot.
 */
(function (root) {
  'use strict';
  const LP = typeof module !== 'undefined' && module.exports ? require('./engine.js') : root.LP;

  const NEED = 5; // pipes to win here; a real two-player game needs 12

  // Cards by what they are. Hands are what each player starts with; draws come in turn order.
  const HAND = ['iron H', 'iron L2', 'leaky H', 'cap', 'copper T1'];
  const DRAWS = ['leaky L1', 'copper V', 'iron L2', 'cap', 'iron T2', 'iron V', 'copper H'];
  const BOT_HAND = ['copper H', 'leaky V', 'copper H', 'leaky L2', 'cap'];
  const BOT_DRAWS = ['iron L1', 'copper L1', 'iron V', 'iron L2', 'copper V', 'iron L1', 'copper V'];

  // Your turns, in order. x, y: the spot, counted from your valve. `picked` replaces `text` once
  // the card (or the Wrench button) is chosen.
  const STEPS = [
    { type: 'pipe', card: 'iron H', x: -1, y: 0,
      text: 'The red handle is your valve. Water starts there, and you build a line of pipes from it. Tap the glowing card.',
      picked: 'Now tap the marked spot next to your valve. You can also drag cards there.' },
    { type: 'pipe', card: 'iron L2', x: -2, y: 0, flip: true,
      text: 'You play one card a turn, and pipes have to join up. This time you need a bend. Tap the glowing card.',
      picked: 'It’s the wrong way up. Tap the card again to turn it over, then tap the marked spot.',
      turned: 'That fits. Tap the marked spot.' },
    { type: 'cover', card: 'copper V', x: -2, y: 1,
      text: 'Rusty put a leaky pipe on your line! You can’t build until it’s fixed. A good pipe of the same shape will do it. Tap the glowing card.',
      picked: 'Tap the leak to cover it. The new pipe counts toward your line.' },
    { type: 'pipe', card: 'leaky H', x: -3, y: 0, theirs: true,
      text: 'All fixed. Now get Rusty back! The glowing card is a leaky pipe, and those go on other players’ lines. Tap it.',
      picked: 'This is Rusty’s line. Tap the marked spot at the end of it.' },
    { type: 'pipe', card: 'iron L2', x: -2, y: 2, flip: false,
      text: 'Rusty had to spend a turn and a wrench to fix that. Keep building: this bend points your line left again.',
      picked: 'Tap the marked spot.' },
    { type: 'wrench', x: -2, y: 2,
      text: 'Another leak, and none of your cards match it. You have two wrenches for times like this. Tap Wrench.',
      picked: 'Now tap the leak.',
      discard: 'Fixed! After using a wrench you throw one card away. Tap any card, then tap Discard.' },
    { type: 'pipe', card: 'copper H', x: -3, y: 2,
      text: 'One more pipe and your line is long enough. When it ends pointing left or right, away from your valve, the spout goes on by itself.',
      picked: 'Tap the marked spot and let the water run!' },
  ];
  const BOT_STEPS = [
    { type: 'pipe', card: 'copper H', x: -1, y: 0 },
    { type: 'pipe', card: 'leaky V', x: -2, y: 1, theirs: true },
    { type: 'pipe', card: 'copper H', x: -2, y: 0 },
    { type: 'wrench', x: -3, y: 0 },
    { type: 'cover', card: 'leaky L2', x: -2, y: 2, theirs: true, flip: false },
    { type: 'pipe', card: 'iron L2', x: -4, y: 0, flip: true },
  ];

  const nameOf = (c) => (c.kind === 'pipe' ? c.mat + ' ' + c.shape : c.kind === 'cap' && LP.capHasLeak(c) ? 'leaky cap' : c.kind);

  function newGame(name) {
    const g = LP.newGame({ players: [{ name: name || 'You', kind: 'human', color: 'blue' }, { name: 'Rusty', kind: 'bot', color: 'orange' }], table: 'endless', deck: 'tuned', seed: 1, firstDraw: false });
    const pool = g.deck.concat(g.players[0].hand, g.players[1].hand);
    const take = (what) => pool.splice(pool.findIndex((c) => nameOf(c) === what), 1)[0];
    g.players[0].hand = HAND.map(take);
    g.players[1].hand = BOT_HAND.map(take);
    const mine = DRAWS.map(take);
    const theirs = BOT_DRAWS.map(take);
    const order = [];
    mine.forEach((c, k) => order.push(c, theirs[k]));
    g.deck = pool.concat(order.reverse()); // cards are drawn from the end
    const first = g.deck.pop();
    g.players[0].hand.push(first);
    g.drawn = first.id;
    g.required = NEED;
    g.lesson = true;
    return g;
  }

  // The turn a step belongs to: yours are turns 1, 3, 5…, Rusty's 2, 4, 6…
  const stepNo = (g) => Math.floor((g.turns - 1) / 2);

  function moveFor(g, p, step) {
    const target = step.theirs ? 1 - p : p;
    const b = g.players[target].board;
    const m = { type: step.type, target, i: b.valve + step.x + step.y * b.w };
    if (!step.card) return m;
    m.cardId = g.players[p].hand.find((c) => nameOf(c) === step.card).id;
    m.flip = !!step.flip;
    return m;
  }
  // What the player should do now: { n, of, step, move }. While finishing a wrench repair,
  // move is null: any card may be discarded.
  function current(g) {
    if (g.phase === 'over' || g.turn !== 0) return null;
    const n = stepNo(g);
    const step = STEPS[n];
    return { n: n + 1, of: STEPS.length, step, move: g.phase === 'wrenchDiscard' ? null : moveFor(g, 0, step) };
  }
  function allows(g, m) {
    const c = current(g);
    if (!c) return false;
    if (!c.move) return m.type === 'discard';
    return m.type === c.move.type && m.cardId === c.move.cardId && m.i === c.move.i;
  }
  function botMove(g) {
    if (g.phase === 'wrenchDiscard') return { type: 'discard', cardId: g.players[1].hand.find((c) => c.kind === 'cap').id };
    return moveFor(g, 1, BOT_STEPS[stepNo(g)]);
  }

  const api = { newGame, current, allows, botMove, STEPS, NEED };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LP = Object.assign(root.LP || {}, { lesson: api });
})(typeof window !== 'undefined' ? window : globalThis);
