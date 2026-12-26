// The Open games list (server/lobby.js), with a fake clock.
// node test/lobby.test.js
const assert = require('assert');
const { Lobby } = require('../server/lobby.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (e) {
    console.log('FAIL  ' + name + '\n      ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n      ') : e));
    process.exitCode = 1;
  }
}
const entry = (code, n) => ({ code, label: 'Copper Elbow', seats: new Array(n || 1).fill({ color: 'blue', kind: 'human' }), opts: { table: 'classic', deck: 'tuned' } });
const mk = (cfg) => {
  const c = { t: 1000 };
  c.lobby = new Lobby(() => c.t, cfg);
  return c;
};
const codes = (l) => l.view().rooms.map((r) => r.code);

test('set, refresh and drop; only real changes count', () => {
  const { lobby } = mk();
  assert.deepStrictEqual(lobby.view(), { t: 'rooms', v: 1, rooms: [] });
  assert.strictEqual(lobby.set('ABCD', entry('ABCD')), true);
  assert.strictEqual(lobby.set('ABCD', entry('ABCD')), false, 'the same entry again is a keep-alive');
  assert.strictEqual(lobby.set('ABCD', entry('ABCD', 2)), true);
  assert.strictEqual(lobby.view().rooms[0].seats.length, 2);
  assert.strictEqual(lobby.drop('ABCD'), true);
  assert.strictEqual(lobby.drop('ABCD'), false);
  assert.strictEqual(lobby.set('ABCD', null), false, 'null drops (nothing there)');
});

test('the most recently changed games come first, at most ten shown', () => {
  const c = mk();
  for (let k = 0; k < 12; k++) {
    c.t += 10;
    c.lobby.set('R' + k, entry('R' + k));
  }
  assert.strictEqual(c.lobby.view().rooms.length, 10);
  assert.strictEqual(codes(c.lobby)[0], 'R11');
  c.t += 10;
  assert.strictEqual(c.lobby.set('R0', entry('R0', 2)), true, 'a change brings a hidden game into view');
  assert.strictEqual(codes(c.lobby)[0], 'R0');
  c.t += 10;
  assert.strictEqual(c.lobby.set('R1', entry('R1', 3)), true);
  c.t += 10;
  assert.strictEqual(c.lobby.drop('R5'), true);
  assert.strictEqual(c.lobby.size, 11);
});

test('games not heard from for the expiry time are dropped; keep-alives hold them', () => {
  const c = mk({ ttlMs: 1000 });
  c.lobby.set('A', entry('A'));
  c.lobby.set('B', entry('B'));
  assert.strictEqual(c.lobby.nextExpiry(), 2000);
  c.t = 1800;
  c.lobby.set('A', entry('A')); // keep-alive
  assert.strictEqual(c.lobby.sweep(), false);
  c.t = 2001;
  assert.strictEqual(c.lobby.sweep(), true);
  assert.deepStrictEqual(codes(c.lobby), ['A']);
  assert.strictEqual(c.lobby.nextExpiry(), 2800);
  c.t = 2900;
  assert.strictEqual(c.lobby.sweep(), true);
  assert.strictEqual(c.lobby.nextExpiry(), null);
});

test('a full lobby turns new games away (they still work by code)', () => {
  const { lobby } = mk({ maxEntries: 2 });
  lobby.set('A', entry('A'));
  lobby.set('B', entry('B'));
  assert.strictEqual(lobby.set('C', entry('C')), false);
  assert.strictEqual(lobby.size, 2);
  assert.strictEqual(lobby.set('A', entry('A', 2)), true, 'games already listed still update');
});

test('after a restart, saved games are kept until they miss their keep-alive', () => {
  const c = mk({ ttlMs: 1000 });
  c.lobby.set('A', entry('A'));
  c.lobby.set('B', entry('B'));
  const saved = JSON.parse(JSON.stringify(c.lobby.save()));
  const d = mk({ ttlMs: 1000 });
  d.t = 50000;
  d.lobby.load(saved);
  assert.deepStrictEqual(codes(d.lobby).sort(), ['A', 'B']);
  d.t = 50800;
  d.lobby.set('A', entry('A'));
  d.t = 51001;
  assert.strictEqual(d.lobby.sweep(), true);
  assert.deepStrictEqual(codes(d.lobby), ['A']);
  d.lobby.load([null, {}, { entry: {} }]);
  assert.strictEqual(d.lobby.size, 1, 'junk in storage is ignored');
});

console.log(`\n${passed} passed`);
