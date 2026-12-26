// The guided first game's script against the real rules, and the gentle Easy level.
const assert = require('assert');
const LP = require('../src/engine.js');
const L = require('../src/lesson.js');
const B = require('../src/bot.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok  ' + name);
  } catch (e) {
    console.log('FAIL ' + name + '\n   ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n   ') : e));
    process.exitCode = 1;
  }
}

// Play the whole script. onTurn(game, current) runs before each of the player's moves;
// `drop` picks which card goes after the wrench.
function playThrough(onTurn, drop) {
  const g = L.newGame();
  for (let k = 0; k < 40 && g.phase !== 'over'; k++) {
    let m;
    if (g.turn === 0) {
      const c = L.current(g);
      if (onTurn) onTurn(g, c);
      m = c.move || { type: 'discard', cardId: g.players[0].hand[drop || 0].id };
      assert(L.allows(g, m), 'step ' + c.n + ' allows its own move');
    } else m = L.botMove(g);
    const r = LP.applyMove(g, g.turn, m);
    assert(r.ok, 'turn ' + g.turns + ': ' + r.reason);
  }
  return g;
}

test('the script plays by the rules and you win on the last step, whichever card you discard', () => {
  for (let d = 0; d < 5; d++) {
    const g = playThrough(null, d);
    assert.strictEqual(g.winner, 0);
    assert.strictEqual(g.turns, L.STEPS.length * 2 - 1);
  }
});

test('each card to play has exactly one place to go, and nothing else is allowed', () => {
  playThrough((g, c) => {
    if (!c.move) return;
    const all = LP.legalMoves(g, 0);
    assert.strictEqual(all.filter((m) => L.allows(g, m)).length, 1, 'step ' + c.n);
    if (c.move.cardId) assert.strictEqual(all.filter((m) => m.cardId === c.move.cardId && m.type !== 'discard').length, 1, 'step ' + c.n);
  });
});

test('the words match the table: the wrench step comes when no card can fix the leak', () => {
  playThrough((g, c) => {
    if (c.move && c.move.type === 'wrench') assert(!LP.legalMoves(g, 0).some((m) => m.type === 'cover' && m.target === 0));
  });
});

test('Easy springs far fewer leaks than Normal, and loses to it more often than not', () => {
  const leaks = [0, 0];
  let easyWins = 0;
  const N = 60;
  for (let s = 0; s < N; s++) {
    const g = LP.newGame({ players: [{ name: 'A', kind: 'bot' }, { name: 'B', kind: 'bot' }], table: 'endless', deck: 'tuned', seed: 900 + s, first: s % 2 });
    const bots = [B.forLevel('easy'), B.forLevel('normal')];
    while (g.phase !== 'over') {
      const p = g.turn;
      const m = bots[p].chooseMove(g, p);
      if (m.target === 1 - p) leaks[p]++;
      assert(LP.applyMove(g, p, m).ok);
    }
    if (g.winner === 0) easyWins++;
  }
  assert(leaks[0] < leaks[1] / 2, `Easy ${leaks[0]}, Normal ${leaks[1]}`);
  assert(easyWins < N / 2, `Easy won ${easyWins} of ${N}`);
});

console.log(`\n${passed} passed`);
