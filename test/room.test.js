// Online room logic (server/room.js), driven directly with a fake host: no sockets, no clock.
// Both hosts (the Node server and the Cloudflare Durable Object) run this same code.
// node test/room.test.js
const assert = require('assert');
const LP = require('../src/engine.js');
const B = require('../src/bot.js');
const { Room } = require('../server/room.js');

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

// A host that records what the room sends and which timer it asked for.
function host(cfg) {
  const h = { sent: {}, closed: [], timer: null, clock: 1000, tokens: 0 };
  h.io = {
    send: (conn, msg) => (h.sent[conn] = h.sent[conn] || []).push(JSON.parse(JSON.stringify(msg))),
    close: (conn) => h.closed.push(conn),
    timer: (ms) => (h.timer = ms),
    now: () => h.clock,
    token: () => 'tok' + ++h.tokens,
  };
  h.room = new Room(h.io, 'ABCD', Object.assign({ botMs: 900, awayMs: 30000, maxLevel: 'normal' }, cfg || {}));
  h.last = (conn, t) => (h.sent[conn] || []).filter((m) => m.t === t).pop();
  h.say = (conn, msg) => h.room.onMessage(conn, msg);
  return h;
}
// A started two-human game: a (host) and b.
function twoPlayers(cfg) {
  const h = host(cfg);
  h.say('a', { t: 'create', name: 'Ann', opts: { table: 'classic', deck: 'tuned', level: 'normal' } });
  h.say('b', { t: 'join', name: 'Bob' });
  h.say('a', { t: 'start' });
  return h;
}
// A move the engine accepts for whoever is to play, chosen by the Normal computer.
const aMove = (h) => B.forLevel('normal').chooseMove(h.room.game, h.room.game.turn);
const connOfTurn = (h) => h.room.s.seats[h.room.game.turn].conn;

test('create, join and start', () => {
  const h = host();
  h.say('a', { t: 'create', name: 'Ann', opts: { table: 'shared', deck: 'tuned', level: 'normal' } });
  assert.strictEqual(h.last('a', 'joined').code, 'ABCD');
  assert.ok(h.last('a', 'joined').token, 'the creator gets a seat token');
  h.say('b', { t: 'join', name: 'Bob' });
  assert.deepStrictEqual(h.last('a', 'room').seats.map((x) => x.name), ['Ann', 'Bob']);
  assert.strictEqual(h.last('b', 'room').seat, 1);
  h.say('b', { t: 'start' });
  assert.strictEqual(h.room.game, null, 'only the host can start');
  h.say('a', { t: 'start' });
  assert.ok(h.room.game, 'the host starts the game');
  assert.strictEqual(h.last('b', 'state').game.table, 'shared');
});

test('a second create for the same room is refused; joining an unknown room says so', () => {
  const h = host();
  h.say('a', { t: 'create', name: 'Ann' });
  h.say('z', { t: 'create', name: 'Zed' });
  assert.ok(h.last('z', 'error'));
  const fresh = host();
  fresh.say('b', { t: 'join', name: 'Bob' });
  assert.ok(fresh.last('b', 'gone'), 'no such game');
});

test("each seat sees its own hand and nobody else's, and never the deck", () => {
  const h = twoPlayers();
  const real = h.room.game;
  for (const [conn, seat] of [['a', 0], ['b', 1]]) {
    const g = h.last(conn, 'state').game;
    assert.deepStrictEqual(g.players[seat].hand, real.players[seat].hand, 'own hand is real');
    const other = g.players[1 - seat].hand;
    assert.strictEqual(other.length, real.players[1 - seat].hand.length, 'the count is public');
    assert.ok(other.every((c) => c.kind === 'hidden'), 'the cards are not');
    assert.ok(g.deck.every((c) => c === 0), 'deck order is hidden');
    assert.strictEqual(g.rng, 0, 'so is the shuffle state');
    const text = JSON.stringify(g);
    for (const c of real.players[1 - seat].hand) assert.ok(!text.includes('"' + c.id + '"'), "an opponent's card id leaked");
    assert.strictEqual(g.drawn, real.turn === seat ? real.drawn : null, 'only the player to move learns which card they drew');
  }
});

test('moves: out of turn and illegal ones are refused, a legal one reaches everyone', () => {
  const h = twoPlayers();
  const g = h.room.game;
  const turnConn = connOfTurn(h);
  const waitConn = turnConn === 'a' ? 'b' : 'a';
  const seq = g.seq;
  h.say(waitConn, { t: 'move', move: aMove(h) });
  assert.ok(/turn/.test(h.last(waitConn, 'error').text), 'not your turn');
  assert.strictEqual(g.seq, seq, 'nothing changed');
  h.say(turnConn, { t: 'move', move: { type: 'pipe', cardId: 'nope', i: 3 } });
  assert.ok(h.last(turnConn, 'error'), 'a card you do not hold');
  assert.strictEqual(g.seq, seq, 'still nothing changed');
  const before = (h.sent[waitConn] || []).filter((m) => m.t === 'state').length;
  const p = g.turn;
  h.say(turnConn, { t: 'move', move: aMove(h) });
  assert.notStrictEqual(g.seq, seq, 'the move was applied');
  const states = h.sent[waitConn].filter((m) => m.t === 'state');
  assert.strictEqual(states.length, before + 1, 'the other player hears about it');
  assert.strictEqual(states.pop().ev.p, p);
});

test('someone without a seat cannot move or change the room', () => {
  const h = twoPlayers();
  const seq = h.room.game.seq;
  h.say('x', { t: 'move', move: aMove(h) });
  h.say('x', { t: 'start' });
  h.say('x', { t: 'addbot' });
  assert.strictEqual(h.room.game.seq, seq);
  assert.strictEqual(h.room.s.seats.length, 2);
  h.say('x', { t: 'join', name: 'Late' });
  assert.ok(/started/.test(h.last('x', 'error').text), 'no joining a running game');
});

test('a computer seat moves when the timer fires, at no more than the allowed level', () => {
  const h = host({ maxLevel: 'normal' });
  h.say('a', { t: 'create', name: 'Ann', opts: { table: 'classic', deck: 'tuned', level: 'hard' } });
  assert.strictEqual(h.room.s.opts.level, 'normal', 'hard is capped by the host setting');
  h.say('a', { t: 'addbot' });
  h.say('a', { t: 'start' });
  const g = h.room.game;
  let guard = 0;
  while (g.phase !== 'over' && guard++ < 400) {
    if (h.room.s.seats[g.turn].kind === 'bot') {
      assert.ok(h.timer > 0, 'the room asks for a timer on a computer turn');
      const seq = g.seq;
      h.room.onTimer();
      assert.notStrictEqual(g.seq, seq, 'the computer moved');
    } else {
      assert.strictEqual(h.timer, null, 'no timer while waiting for a person who is here');
      h.say('a', { t: 'move', move: aMove(h) });
    }
  }
  assert.strictEqual(g.phase, 'over', 'the game finishes');
  assert.strictEqual(h.timer, null, 'and no timer is left running');
});

test('a dropped player keeps their seat and comes back with their token', () => {
  const h = twoPlayers();
  const token = h.last('b', 'joined').token;
  h.room.onClose('b', false);
  assert.strictEqual(h.room.s.seats[1].kind, 'human', 'still their seat');
  assert.strictEqual(h.last('a', 'room').seats[1].online, false, 'shown as away');
  h.say('b2', { t: 'resume', token: 'wrong' });
  assert.ok(h.last('b2', 'gone'), 'a wrong token gets nothing');
  h.say('b3', { t: 'resume', token });
  assert.strictEqual(h.room.s.seats[1].conn, 'b3');
  assert.deepStrictEqual(h.last('b3', 'state').game.players[1].hand, h.room.game.players[1].hand, 'and they see their hand again');
});

test('a computer covers for a player who stays away, and stops when they return', () => {
  const h = twoPlayers({ awayMs: 30000, botMs: 900 });
  const g = h.room.game;
  const away = g.turn;
  const conn = h.room.s.seats[away].conn;
  const token = h.last(conn, 'joined').token;
  h.room.onClose(conn, false);
  assert.ok(h.timer > 900 && h.timer <= 30000, 'waits the away time first: ' + h.timer);
  const seq = g.seq;
  h.room.onTimer();
  assert.notStrictEqual(g.seq, seq, 'then plays for them');
  // back before their next turn comes round
  h.say('again', { t: 'resume', token });
  while (g.turn !== away && g.phase !== 'over') h.say(connOfTurn(h), { t: 'move', move: aMove(h) });
  if (g.phase !== 'over') {
    assert.strictEqual(h.timer, null, 'no cover while they are here');
    const s2 = g.seq;
    h.room.onTimer();
    assert.strictEqual(g.seq, s2, 'a stale timer does nothing');
  }
});

test('leaving for good mid-game hands the seat to a computer; the last person out empties the room', () => {
  const h = twoPlayers();
  h.say('b', { t: 'leave' });
  assert.strictEqual(h.room.s.seats[1].kind, 'bot');
  assert.strictEqual(h.room.empty, false);
  h.say('a', { t: 'leave' });
  assert.strictEqual(h.room.empty, true);
});

test('a saved room loads back the same, in every table mode', () => {
  for (const table of ['classic', 'endless', 'shared']) {
    const h = host();
    h.say('a', { t: 'create', name: 'Ann', opts: { table, deck: 'tuned', level: 'normal' } });
    h.say('a', { t: 'addbot' });
    h.say('a', { t: 'start' });
    for (let k = 0; k < 12 && h.room.game.phase !== 'over'; k++) {
      if (h.room.s.seats[h.room.game.turn].kind === 'bot') h.room.onTimer();
      else h.say('a', { t: 'move', move: aMove(h) });
    }
    const data = JSON.parse(JSON.stringify(h.room.save())); // what storage would hand back
    const h2 = host();
    const r2 = Room.load(h2.io, data, h.room.cfg);
    const plain = (g) => JSON.parse(JSON.stringify(LP.packGame(g)));
    assert.deepStrictEqual(plain(r2.game), plain(h.room.game), table + ': same game');
    r2.reconcile([]); // the new host has none of the old connections
    assert.strictEqual(r2.s.seats[0].conn, null, table + ': old connection is marked away');
    assert.strictEqual(r2.s.seats[0].token, h.room.s.seats[0].token, table + ': the seat token survives');
    // both copies choose the same next move
    const p = h.room.game.turn;
    assert.deepStrictEqual(B.forLevel('normal').chooseMove(r2.game, p), B.forLevel('normal').chooseMove(h.room.game, p), table + ': same next move');
  }
});

// ---- a Hard computer thinking a piece at a time (how the Cloudflare host runs it) ----
const copyOf = (g) => LP.unpackGame(JSON.parse(JSON.stringify(LP.packGame(g))));
// A two-seat game against a Hard computer on a host that slices the search. Plays the person's
// first move and returns what Hard would choose in reply if it thought straight through.
function hardGame(cfg) {
  const h = host(Object.assign({ maxLevel: 'hard', slice: 2, thinkMs: 2600 }, cfg || {}));
  h.say('a', { t: 'create', name: 'Ann', opts: { table: 'shared', deck: 'tuned', level: 'hard' } });
  h.say('a', { t: 'addbot' });
  h.say('a', { t: 'start' });
  const g = h.room.game;
  assert.strictEqual(g.turn, 0, 'the person moves first in the first game');
  const mine = aMove(h);
  const twin = copyOf(g);
  LP.applyMove(twin, 0, mine);
  h.expected = B.makeSearchBot({}, { budgetMs: 1e9 }).chooseMove(twin, 1);
  h.say('a', { t: 'move', move: mine });
  h.asked = (h.last('a', 'think') || {}).n || 0;
  h.botEv = () => h.sent.a.filter((m) => m.t === 'state' && m.ev && m.ev.p === 1).pop();
  return h;
}

test('sliced Hard: the page is asked for ticks, and with them the computer plays the full Hard move', () => {
  const h = hardGame();
  const g = h.room.game;
  assert.strictEqual(g.turn, 1);
  assert.ok(h.asked > 20, 'asked for ticks: ' + h.asked);
  assert.strictEqual(h.timer, 900, 'the usual pause is still the timer');
  const seq = g.seq;
  for (let k = 0; k < h.asked; k++) assert.strictEqual(h.say('a', { t: 'tick' }), 'quiet', 'a tick changes nothing by itself');
  assert.strictEqual(g.seq, seq, 'no move until the pause is up');
  h.room.onTimer();
  assert.deepStrictEqual(h.botEv().ev.move, h.expected, 'same move as Hard thinking straight through');
});

test('sliced Hard: no ticks at all (an old page) means a Normal move, on time', () => {
  const h = hardGame();
  const g = h.room.game;
  const seq = g.seq;
  h.room.onTimer();
  assert.notStrictEqual(g.seq, seq, 'it moved at the first timer');
  assert.ok(h.botEv(), 'and everyone was told');
});

test('sliced Hard: a slow search gets one extension, then moves the moment it finishes', () => {
  const h = hardGame();
  const g = h.room.game;
  const seq = g.seq;
  const half = Math.floor(h.asked / 2);
  for (let k = 0; k < half; k++) h.say('a', { t: 'tick' });
  h.room.onTimer();
  assert.strictEqual(g.seq, seq, 'not finished: no move yet');
  assert.strictEqual(h.timer, 2600, 'one extension');
  let moved = false;
  for (let k = half; k < h.asked && !moved; k++) moved = h.say('a', { t: 'tick' }) !== 'quiet';
  assert.ok(moved && g.seq !== seq, 'the tick that finishes the search makes the move');
  assert.deepStrictEqual(h.botEv().ev.move, h.expected, 'and it is the full Hard move');
});

test('sliced Hard: if the ticks stop, the computer moves with what it has when the extension ends', () => {
  const h = hardGame();
  const g = h.room.game;
  const seq = g.seq;
  for (let k = 0; k < 5; k++) h.say('a', { t: 'tick' });
  h.room.onTimer(); // extension
  assert.strictEqual(g.seq, seq);
  h.room.onTimer(); // out of time
  assert.notStrictEqual(g.seq, seq, 'it moved');
});

test('sliced Hard: ticks from outside the game, or beyond what was asked, do nothing', () => {
  const h = hardGame();
  const j = h.room.job;
  h.say('stranger', { t: 'tick' });
  assert.strictEqual(j.ticks, 0, 'a stranger cannot drive the search');
  for (let k = 0; k < h.asked + 50; k++) h.say('a', { t: 'tick' });
  assert.ok(j.ticks <= h.asked, 'no more work than was asked for');
  assert.ok(j.search.done, 'and that was enough to finish');
});

test('sliced Hard: if the page sending ticks leaves, another player is asked', () => {
  const h = host({ maxLevel: 'hard', slice: 2 });
  h.say('a', { t: 'create', name: 'Ann', opts: { table: 'classic', deck: 'tuned', level: 'hard' } });
  h.say('b', { t: 'join', name: 'Bob' });
  h.say('a', { t: 'addbot' });
  h.say('a', { t: 'start' });
  while (h.room.s.seats[h.room.game.turn].kind !== 'bot') h.say(connOfTurn(h), { t: 'move', move: aMove(h) });
  assert.ok(h.last('a', 'think') && !h.last('b', 'think'), 'the host is asked first');
  h.room.onClose('a', false);
  assert.ok(h.last('b', 'think'), 'then the player who is still here');
});

test('a host with no limit thinks in one go: no ticks asked, Hard move at the timer', () => {
  const h = hardGame({ slice: 0 });
  assert.strictEqual(h.asked, 0);
  h.room.onTimer();
  assert.deepStrictEqual(h.botEv().ev.move, h.expected);
});

test('reactions reach everyone at the table, one a second each, and change nothing', () => {
  const h = twoPlayers();
  const before = JSON.stringify(h.room.save());
  assert.strictEqual(h.say('b', { t: 'react', k: 1 }), 'quiet', 'nothing to save');
  assert.deepStrictEqual(h.last('a', 'react'), { t: 'react', seat: 1, k: 1 });
  assert.deepStrictEqual(h.last('b', 'react'), { t: 'react', seat: 1, k: 1 }, 'the sender sees it too');
  h.say('b', { t: 'react', k: 2 });
  assert.strictEqual(h.last('a', 'react').k, 1, 'a second one straight away is dropped');
  h.clock += 1500;
  h.say('b', { t: 'react', k: 2 });
  assert.strictEqual(h.last('a', 'react').k, 2, 'a moment later it goes through');
  h.clock += 1500;
  h.say('b', { t: 'react', k: 99 });
  h.say('stranger', { t: 'react', k: 0 });
  assert.strictEqual(h.sent.a.filter((m) => m.t === 'react').length, 2, 'unknown reactions and strangers are ignored');
  assert.strictEqual(JSON.stringify(h.room.save()), before, 'the room is unchanged');
});

test('names are cleaned and kept unique', () => {
  const h = host();
  h.say('a', { t: 'create', name: '<b>Ann</b>' });
  h.say('b', { t: 'join', name: 'bAnn/b' });
  h.say('c', { t: 'join', name: 'You' });
  const names = h.last('a', 'room').seats.map((x) => x.name);
  assert.ok(!names.join('').includes('<'), 'no markup: ' + names);
  assert.strictEqual(new Set(names.map((n) => n.toLowerCase())).size, 3, 'unique: ' + names);
  assert.ok(!names.some((n) => /^you$/i.test(n)), '"You" is reserved');
});

// ---- player colors
const colors = (h, conn) => h.last(conn || 'a', 'room').seats.map((x) => x.color);

test('colors: each player gets the one they ask for if free, else the first free; computers too', () => {
  const h = host();
  h.say('a', { t: 'create', name: 'Ann', color: 'teal' });
  h.say('b', { t: 'join', name: 'Bob', color: 'teal' }); // taken: first free
  h.say('c', { t: 'join', name: 'Cy', color: 'nonsense' });
  h.say('a', { t: 'addbot' });
  assert.deepStrictEqual(colors(h), ['teal', 'blue', 'orange', 'green']);
  h.say('a', { t: 'start' });
  assert.deepStrictEqual(h.last('b', 'state').game.players.map((p) => p.color), ['teal', 'blue', 'orange', 'green'], 'every view carries the colors');
  assert.deepStrictEqual(h.room.game.players.map((p) => p.color), ['teal', 'blue', 'orange', 'green']);
});

test('colors: change your own in the lobby; a taken or unknown color is refused', () => {
  const h = host();
  h.say('a', { t: 'create', name: 'Ann' });
  h.say('b', { t: 'join', name: 'Bob' });
  h.say('b', { t: 'color', color: 'red' });
  assert.deepStrictEqual(colors(h), ['blue', 'red']);
  h.say('b', { t: 'color', color: 'blue' });
  assert.match(h.last('b', 'error').text, /Ann already has blue/);
  assert.deepStrictEqual(colors(h, 'b'), ['blue', 'red'], 'the refused player is sent the real picks');
  h.say('b', { t: 'color', color: 'mauve' });
  assert.match(h.last('b', 'error').text, /Pick one/);
  h.say('b', { t: 'color', seat: 0, color: 'gold' });
  assert.match(h.last('b', 'error').text, /can't change that player/);
  assert.deepStrictEqual(colors(h), ['blue', 'red']);
  const before = JSON.stringify(h.room.save());
  assert.strictEqual(h.say('b', { t: 'color', color: 'red' }), 'quiet', 'picking the color you have changes nothing');
  assert.strictEqual(JSON.stringify(h.room.save()), before);
});

test("colors: the host can recolor a computer, not another person; nobody mid-game", () => {
  const h = host();
  h.say('a', { t: 'create', name: 'Ann' });
  h.say('b', { t: 'join', name: 'Bob' });
  h.say('a', { t: 'addbot' });
  h.say('a', { t: 'color', seat: 2, color: 'purple' });
  h.say('b', { t: 'color', seat: 2, color: 'gold' }); // not the host
  h.say('a', { t: 'color', seat: 1, color: 'gold' }); // a person
  assert.deepStrictEqual(colors(h), ['blue', 'orange', 'purple']);
  h.say('a', { t: 'start' });
  h.say('a', { t: 'color', color: 'teal' });
  assert.match(h.last('a', 'error').text, /between games/);
  assert.strictEqual(h.room.s.seats[0].color, 'blue');
});

test('colors: after a game you can change, and the next game uses it', () => {
  const h = twoPlayers();
  h.room.game.phase = 'over';
  h.say('a', { t: 'color', color: 'gold' });
  assert.strictEqual(h.last('b', 'state').game.players[0].color, 'gold', 'the finished table shows it at once');
  h.say('a', { t: 'again' });
  assert.deepStrictEqual(h.room.game.players.map((p) => p.color), ['gold', 'orange']);
});

test('colors: stay with the seat through removal, reconnects, leaving mid-game and a reload', () => {
  const h = host();
  h.say('a', { t: 'create', name: 'Ann' });
  h.say('b', { t: 'join', name: 'Bob' });
  h.say('c', { t: 'join', name: 'Cy' });
  h.say('a', { t: 'remove', seat: 1 });
  assert.deepStrictEqual(colors(h), ['blue', 'green'], 'removing Bob leaves Cy green');
  h.say('d', { t: 'join', name: 'Di' });
  assert.deepStrictEqual(colors(h), ['blue', 'green', 'orange'], "Bob's color is free again");
  h.say('a', { t: 'start' });
  const tok = h.last('c', 'joined').token;
  h.room.onClose('c', false);
  h.say('c2', { t: 'resume', code: 'ABCD', token: tok, color: 'red' });
  assert.strictEqual(h.room.s.seats[1].color, 'green', 'a resume keeps the seat color');
  h.say('d', { t: 'leave' });
  assert.strictEqual(h.room.s.seats[2].kind, 'bot');
  assert.strictEqual(h.room.s.seats[2].color, 'orange', 'the computer that takes over keeps it');
  const r = Room.load(h.io, JSON.parse(JSON.stringify(h.room.save())));
  assert.deepStrictEqual(r.game.players.map((p) => p.color), ['blue', 'green', 'orange']);
});

test('colors: rooms saved before colors existed get the defaults in seat order', () => {
  const h = twoPlayers();
  h.say('a', { t: 'addbot' }); // refused mid-game; just a 2-seat game
  const old = JSON.parse(JSON.stringify(h.room.save()));
  for (const x of old.seats) delete x.color;
  for (const p of old.game.players) delete p.color;
  const r = Room.load(h.io, old);
  assert.deepStrictEqual(r.s.seats.map((x) => x.color), ['blue', 'orange']);
  assert.deepStrictEqual(r.game.players.map((p) => p.color), ['blue', 'orange']);
});

test('colors: fillColors keeps good picks, fixes duplicates and unknowns', () => {
  const seats = LP.fillColors([{ color: 'teal' }, { color: 'teal' }, { color: 'nope' }, {}]);
  assert.deepStrictEqual(seats.map((x) => x.color), ['teal', 'blue', 'orange', 'green']);
  assert.strictEqual(new Set(LP.COLOR_IDS).size, LP.COLORS.length);
});

// ---- Open games: the public list, invite-link look-ups, keeping removed players out
const openRoom = () => {
  const h = host();
  h.say('a', { t: 'create', name: 'Ann', opts: { table: 'endless', deck: 'classic' } });
  return h;
};

test('open games: only a waiting, open game with a free seat and a person there is listed', () => {
  const h = openRoom();
  assert.strictEqual(h.room.listing(), null, 'private by default');
  assert.strictEqual(h.last('a', 'room').open, false, 'room info says whether it is open');
  h.say('a', { t: 'open', on: true });
  assert.strictEqual(h.last('a', 'room').open, true);
  const e = h.room.listing();
  assert.strictEqual(e.code, 'ABCD');
  assert.ok(/^[A-Z][a-z]+ [A-Z][a-z]+$/.test(e.label), 'a made-up label: ' + e.label);
  assert.deepStrictEqual(e.opts, { table: 'endless', deck: 'classic' });
  assert.deepStrictEqual(e.seats, [{ color: h.room.s.seats[0].color, kind: 'human' }]);
  assert.ok(!JSON.stringify(e).includes('Ann'), 'no names in the list');
  h.say('a', { t: 'addbot' });
  h.say('b', { t: 'join', name: 'Bob' });
  h.say('a', { t: 'addbot' });
  assert.strictEqual(h.room.listing(), null, 'full');
  h.say('a', { t: 'remove', seat: 3 });
  assert.ok(h.room.listing(), 'a seat is free again');
  h.room.onClose('a', true);
  h.room.onClose('b', true);
  assert.ok(h.room.empty, 'computers alone do not keep a room');
});

test('open games: away players do not keep a game listed; starting takes it off', () => {
  const h = twoPlayers();
  h.say('a', { t: 'again' });
  assert.strictEqual(h.room.listing(), null);
  const k = openRoom();
  k.say('a', { t: 'open', on: true });
  k.say('a', { t: 'addbot' });
  k.room.s.seats[0].conn = null; // the host's connection dropped (a phone asleep, say)
  assert.strictEqual(k.room.listing(), null);
  k.room.s.seats[0].conn = 'a';
  k.say('a', { t: 'start' });
  assert.strictEqual(k.room.listing(), null, 'started');
  k.say('a', { t: 'open', on: false });
  assert.strictEqual(k.room.s.open, true, 'no changes once the game has started');
});

test('open games: only the host can open a game; listingUpdate reports changes once', () => {
  const h = openRoom();
  h.say('b', { t: 'join', name: 'Bob' });
  h.say('b', { t: 'open', on: true });
  assert.strictEqual(h.room.s.open, false, 'not the host');
  assert.strictEqual(h.room.listingUpdate(), null, 'nothing to tell the lobby');
  h.say('a', { t: 'open', on: true });
  const u = h.room.listingUpdate();
  assert.ok(u.set && u.set.code === 'ABCD');
  assert.strictEqual(h.room.listingUpdate(), null, 'unchanged');
  assert.ok(h.room.listingUpdate(true).set, 'a keep-alive re-sends it');
  assert.strictEqual(h.say('a', { t: 'here' }), 'relist');
  assert.strictEqual(h.say('a', { t: 'open', on: true }), 'quiet', 'already open');
  h.say('a', { t: 'open', on: false });
  assert.deepStrictEqual(h.room.listingUpdate(), { drop: true });
  assert.strictEqual(h.room.listingUpdate(), null);
  assert.strictEqual(h.say('a', { t: 'here' }), 'quiet', 'nothing to keep alive');
  assert.notStrictEqual(h.say('x', { t: 'here' }), 'relist', 'no seat, no keep-alive');
});

test('peek: a look at a game seats nobody and says whether you can join', () => {
  const h = host();
  assert.strictEqual(h.say('x', { t: 'peek' }), 'quiet');
  assert.deepStrictEqual([h.last('x', 'peek').ok, h.last('x', 'peek').why], [false, 'gone']);
  h.say('a', { t: 'create', name: 'Ann', opts: { table: 'shared' } });
  h.say('x', { t: 'peek' });
  const p = h.last('x', 'peek');
  assert.deepStrictEqual([p.ok, p.seats, p.opts.table, p.code], [true, 1, 'shared', 'ABCD']);
  assert.ok(!JSON.stringify(p).includes('Ann'));
  assert.strictEqual(h.room.s.seats.length, 1, 'nobody was seated');
  h.say('a', { t: 'addbot' });
  h.say('a', { t: 'addbot' });
  h.say('a', { t: 'addbot' });
  h.say('x', { t: 'peek' });
  assert.strictEqual(h.last('x', 'peek').why, 'full');
  h.say('a', { t: 'start' });
  h.say('x', { t: 'peek' });
  assert.strictEqual(h.last('x', 'peek').why, 'started');
});

test('a player removed from an open game is kept out for ten minutes, by network address', () => {
  const h = openRoom();
  const addr = { a: '1.1.1.1', b: '2.2.2.2', b2: '2.2.2.2', c: '3.3.3.3' };
  h.io.addr = (c) => addr[c] || '';
  h.say('a', { t: 'open', on: true });
  h.say('b', { t: 'join', name: 'Bob' });
  h.say('a', { t: 'remove', seat: 1 });
  h.say('b2', { t: 'join', name: 'Bob' });
  assert.strictEqual(h.room.seatOf('b2'), -1);
  assert.ok(/removed/.test(h.last('b2', 'error').text));
  h.say('c', { t: 'join', name: 'Cy' });
  assert.strictEqual(h.room.seatOf('c'), 1, 'someone else can join');
  h.clock += 10 * 60 * 1000 + 1;
  h.say('b2', { t: 'join', name: 'Bob' });
  assert.strictEqual(h.room.seatOf('b2'), 2, 'welcome back after ten minutes');
  // a private game (friends, by code) keeps nobody out
  const k = openRoom();
  k.io.addr = (c) => addr[c] || '';
  k.say('b', { t: 'join', name: 'Bob' });
  k.say('a', { t: 'remove', seat: 1 });
  k.say('b2', { t: 'join', name: 'Bob' });
  assert.strictEqual(k.room.seatOf('b2'), 1);
});

test('open games: rooms saved before the list existed load as private', () => {
  const h = openRoom();
  const old = JSON.parse(JSON.stringify(h.room.save()));
  delete old.open;
  delete old.listed;
  delete old.bans;
  const r = Room.load(h.io, old);
  assert.strictEqual(r.s.open, false);
  assert.strictEqual(r.listing(), null);
  assert.strictEqual(r.info(0).open, false);
});

// ---- the waiting room holds seats; the table reopens between games; idle and dead players
test('waiting room: a host who drops, alone, keeps the game and their seat', () => {
  const h = host();
  h.say('a', { t: 'create', name: 'Ann' });
  const { token } = h.last('a', 'joined');
  h.room.onClose('a', false);
  assert.ok(!h.room.empty, 'the game is still there');
  assert.strictEqual(h.timer, 15 * 60 * 1000, 'held longer while nobody else is waiting');
  // a friend opens the invite link ten minutes later; the host's time starts afresh
  h.clock += 10 * 60 * 1000;
  h.say('b', { t: 'peek' });
  assert.strictEqual(h.last('b', 'peek').ok, true);
  h.say('b', { t: 'join', name: 'Bob' });
  assert.deepStrictEqual(h.last('b', 'room').seats.map((x) => x.online), [false, true]);
  assert.strictEqual(h.last('b', 'room').host, 0, 'the host is still the host');
  assert.strictEqual(h.timer, 2 * 60 * 1000);
  h.clock += 60000;
  h.say('a2', { t: 'resume', token });
  assert.strictEqual(h.last('a2', 'room').seat, 0);
  assert.strictEqual(h.last('a2', 'room').host, 0);
  assert.strictEqual(h.timer, null, 'nothing left to wait for');
});

test('waiting room: a held seat is let go when its time is up, and the host role moves on', () => {
  const h = host();
  h.say('a', { t: 'create', name: 'Ann' });
  h.say('b', { t: 'join', name: 'Bob' });
  h.room.onClose('a', false);
  h.clock += 60000;
  assert.strictEqual(h.room.onTimer(), 'quiet', 'too early: nothing changes');
  assert.strictEqual(h.timer, 60000);
  h.clock += 60000;
  h.room.onTimer();
  assert.deepStrictEqual(h.last('b', 'room').seats.map((x) => x.name), ['Bob']);
  assert.strictEqual(h.last('b', 'room').host, 0);
  h.room.onClose('b', false);
  h.clock += 15 * 60 * 1000;
  h.room.onTimer();
  assert.ok(h.room.empty, 'nobody came back: the room can go');
});

test('waiting room: choosing to leave frees the seat at once', () => {
  const h = host();
  h.say('a', { t: 'create', name: 'Ann' });
  h.say('b', { t: 'join', name: 'Bob' });
  h.say('a', { t: 'leave' });
  assert.deepStrictEqual(h.last('b', 'room').seats.map((x) => x.name), ['Bob']);
  assert.strictEqual(h.room.s.host, 0);
  h.say('b', { t: 'leave' });
  assert.ok(h.room.empty);
});

// Play the game out with the Normal computer choosing for everyone.
const finish = (h) => {
  for (let k = 0; k < 3000 && h.room.game.phase !== 'over'; k++) h.say(connOfTurn(h), { t: 'move', move: aMove(h) });
  assert.strictEqual(h.room.game.phase, 'over');
};

test('between games: a friend can join, sees the waiting room, and plays from the next game', () => {
  const h = twoPlayers();
  h.say('c', { t: 'join', name: 'Cy' });
  assert.ok(/already started/.test(h.last('c', 'error').text), 'not in the middle of a game');
  finish(h);
  h.say('c', { t: 'peek' });
  assert.strictEqual(h.last('c', 'peek').ok, true);
  h.say('c', { t: 'join', name: 'Cy' });
  assert.strictEqual(h.last('c', 'room').seat, 2);
  assert.strictEqual(h.last('c', 'room').over, true);
  assert.strictEqual(h.last('c', 'state'), undefined, 'the finished game is not theirs');
  h.say('c', { t: 'color', color: 'teal' });
  assert.strictEqual(h.room.s.seats[2].color, 'teal');
  const r = Room.load(h.io, JSON.parse(JSON.stringify(h.room.save())));
  assert.strictEqual(r.s.seats.length, 3, 'and it saves and loads');
  h.say('a', { t: 'again' });
  assert.strictEqual(h.last('c', 'state').game.players.length, 3);
});

test('between games: someone who joined and left again is simply gone', () => {
  const h = twoPlayers();
  finish(h);
  h.say('c', { t: 'join', name: 'Cy' });
  h.say('c', { t: 'leave' });
  assert.strictEqual(h.room.s.seats.length, 2);
});

test('between games: the host can reopen the waiting room and change the table', () => {
  const h = twoPlayers();
  h.say('a', { t: 'lobby' });
  assert.ok(h.room.game, 'not while a game is on');
  h.say('b', { t: 'leave' }); // a computer finishes Bob's game
  for (let k = 0; k < 3000 && h.room.game.phase !== 'over'; k++) connOfTurn(h) ? h.say('a', { t: 'move', move: aMove(h) }) : h.room.onTimer();
  h.say('a', { t: 'lobby' });
  assert.strictEqual(h.room.game, null);
  assert.strictEqual(h.last('a', 'room').started, false);
  assert.deepStrictEqual(h.last('a', 'room').seats.map((x) => x.name), ['Ann'], 'the seat of someone who left is free again');
  h.say('a', { t: 'opts', opts: { table: 'shared' } });
  h.say('c', { t: 'join', name: 'Cy' });
  h.say('a', { t: 'start' });
  assert.strictEqual(h.last('c', 'state').game.table, 'shared');
  const k = twoPlayers();
  finish(k);
  k.say('b', { t: 'lobby' });
  assert.ok(k.room.game, 'only the host');
});

test('idle player: others can nudge, then have a computer play that one turn', () => {
  const h = twoPlayers();
  const on = connOfTurn(h);
  const other = on === 'a' ? 'b' : 'a';
  assert.strictEqual(h.say(other, { t: 'nudge' }), 'quiet');
  assert.strictEqual(h.last(on, 'nudge'), undefined, 'too soon');
  h.clock += 20000;
  h.say(on, { t: 'nudge' });
  h.say(other, { t: 'nudge' });
  h.say(other, { t: 'nudge' });
  assert.strictEqual(h.sent[on].filter((m) => m.t === 'nudge').length, 1, 'one at a time');
  const turns = h.room.game.turns;
  h.say(other, { t: 'cover' });
  assert.ok(/longer/.test(h.last(other, 'error').text));
  h.clock += 40000;
  h.say('z', { t: 'cover' });
  assert.strictEqual(h.room.game.turns, turns, 'not from outside');
  h.say(other, { t: 'cover' });
  assert.strictEqual(h.room.game.turns, turns + 1);
  assert.strictEqual(connOfTurn(h), other);
  assert.strictEqual(h.last(on, 'state').ev.cover, true, 'they are told');
  assert.strictEqual(h.last(other, 'room').idle, 0, 'the clock starts again for the next turn');
  assert.ok(h.room.s.seats.every((x) => x.kind === 'human' && x.conn), 'they keep their seat');
});

test('dead connection: a silent player on turn is put away and covered; a live one is left alone', () => {
  const h = twoPlayers();
  let seen = h.clock;
  h.io.seen = () => seen;
  h.room.schedule();
  assert.strictEqual(h.timer, 150000);
  h.clock += 150000;
  seen = h.clock - 5000;
  assert.strictEqual(h.room.onTimer(), 'quiet', 'thinking, but alive');
  assert.strictEqual(h.timer, 145000);
  const on = connOfTurn(h);
  const p = h.room.game.turn;
  h.clock += 145000;
  h.room.onTimer();
  assert.deepStrictEqual(h.closed, [on]);
  assert.strictEqual(h.room.s.seats[p].conn, null);
  assert.strictEqual(h.timer, 900, 'they have been gone long enough already');
  h.room.onTimer();
  assert.notStrictEqual(h.room.game.turn, p);
});

console.log(`\n${passed} passed`);
