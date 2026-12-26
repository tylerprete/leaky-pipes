/* One game room: seats, lobby, the game itself, computer seats, reconnects.
 *
 * This file knows nothing about sockets, clocks or storage. Whoever hosts it (the Node server
 * in server.js, or the Cloudflare Durable Object in cloudflare/worker.js) passes in `io`:
 *
 *   io.send(conn, msg)   deliver a message to one connection
 *   io.close(conn)       drop a connection
 *   io.timer(ms | null)  call room.onTimer() once after ms (replacing any earlier timer)
 *   io.now()             current time in ms
 *   io.token()           a fresh secret for a seat
 *   io.addr(conn)        optional: the connection's network address (to keep a removed player
 *                        out of an open room for a while); hosts without it skip that check
 *   io.seen(conn)        optional: when the connection last showed a sign of life (ms), or null if
 *                        that isn't known. Only for hosts that can't tell when a phone goes silent
 *
 * `conn` is any string id the host uses for a connection. Everything in room.s is plain data,
 * so the host can save it with room.save() and bring it back with Room.load().
 */
'use strict';
const LP = require('../src/engine.js');
const B = require('../src/bot.js');

const BOT_NAMES = ['Rusty', 'Faucet', 'Gasket'];
const LEVELS = ['easy', 'normal', 'hard'];
const REACTIONS = 8; // how many reactions the page offers (src/ui.js)
const pick = (v, list, d) => (list.includes(v) ? v : d);
// What this server can do that older ones couldn't. The page shows a feature only if it's listed.
//   ping   answers {t:'ping'}, so a page can tell a dead connection from a quiet one
//   lobby  the host can take the table back to the waiting room after a game
//   nudge  waiting players can nudge whoever's turn it is, then have a computer play that turn
const CAN = ['ping', 'lobby', 'nudge'];
const BAN_MS = 10 * 60 * 1000; // a player removed from an open game can't rejoin it for this long

// The name an open game goes by in the public list: made from its code, so no typed text is shown
// to strangers. The code is shown beside it, so two games with the same label are still told apart.
const LABEL_A = ['Copper', 'Brass', 'Iron', 'Silver', 'Golden', 'Rusty', 'Shiny', 'Steady', 'Bubbly', 'Misty', 'Sunny', 'Frosty', 'Lucky', 'Speedy', 'Mossy', 'Breezy'];
const LABEL_B = ['Elbow', 'Valve', 'Faucet', 'Gasket', 'Wrench', 'Drain', 'Spout', 'Nozzle', 'Tap', 'Pump', 'Hose', 'Sprinkler', 'Bucket', 'Fountain', 'Puddle', 'Gutter'];
function label(code) {
  let h = 7;
  for (const ch of String(code)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return LABEL_A[h % 16] + ' ' + LABEL_B[(h >>> 4) % 16];
}

class Room {
  constructor(io, code, cfg) {
    this.io = io;
    // slice: 0 lets a Hard computer think in one go. A host with a tight time limit per event
    // sets it to how many units of the search to run per "tick" message (see think() below);
    // thinkMs is how much longer than botMs such a search may take before the computer moves anyway.
    this.cfg = Object.assign({ botMs: 900, awayMs: 30000, maxLevel: 'hard', slice: 0, thinkMs: 2600, holdMs: 2 * 60 * 1000, aloneMs: 15 * 60 * 1000, nudgeMs: 20000, coverMs: 60000, deadMs: 150000 }, cfg || {});
    // holdMs: how long a seat in the waiting room is kept for someone whose connection dropped;
    // aloneMs: the same when nobody else is there (the host is off sending the invite link).
    // nudgeMs, coverMs: how long a turn must have lasted before others can nudge, or have it played.
    // deadMs: a player on turn whose connection has been silent this long counts as away.
    this.bots = {};
    this.nudged = {}; // connection -> when it last nudged someone
    this.reacted = {}; // connection -> when it last sent a reaction
    this.job = null; // a Hard search in progress (kept in memory only; losing it costs one weaker move)
    this.game = null; // live engine game (unpacked)
    // open: listed in the public Open games list. listed: what the lobby was last told (JSON), so a
    // host only calls the lobby when that changes. bans: [{addr, until}] removed from an open game.
    this.s = { code, seats: [], host: 0, played: 0, opts: null, touched: io.now(), created: false, open: false, listed: null, bans: [] };
  }

  // ---- persistence ----
  save() {
    return Object.assign({}, this.s, { game: this.game ? LP.packGame(this.game) : null });
  }
  static load(io, data, cfg) {
    const r = new Room(io, data.code, cfg);
    r.s = Object.assign({ open: false, listed: null, bans: [] }, data); // older rooms lack the last three
    delete r.s.game;
    r.game = data.game ? LP.unpackGame(data.game) : null;
    // rooms saved before seats had colors get the defaults, in seat order
    LP.fillColors(r.s.seats);
    if (r.game) r.game.players.forEach((pl, i) => r.s.seats[i] && (pl.color = r.s.seats[i].color));
    return r;
  }
  // Connections the host no longer has (after a restart or wake-up) are marked as away.
  reconcile(liveConns) {
    const live = new Set(liveConns);
    for (const s of this.s.seats) {
      if (s.conn && !live.has(s.conn)) {
        s.conn = null;
        s.leftAt = this.io.now();
      }
    }
  }
  // A color for a seat: the one wanted if no one else at the table has it, else the first free one.
  colorFor(want, except) {
    return LP.pickColor(want, this.s.seats.filter((x) => x !== except).map((x) => x.color));
  }
  get over() {
    return !!this.game && this.game.phase === 'over';
  }
  get playing() {
    return !!this.game && !this.over;
  }
  get empty() {
    return !this.s.created || !this.s.seats.some((x) => x.kind !== 'bot');
  }

  // ---- helpers ----
  seatOf(conn) {
    return this.s.seats.findIndex((x) => x.conn === conn);
  }
  cleanName(raw, fallback) {
    let n = String(raw || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 14) || fallback;
    if (/^you$/i.test(n)) n = fallback; // "You" is reserved by the rules text
    const taken = new Set(this.s.seats.map((x) => x.name.toLowerCase()));
    let out = n;
    for (let k = 2; taken.has(out.toLowerCase()); k++) out = n.slice(0, 12) + ' ' + k;
    return out;
  }
  opts(o, base) {
    o = o || {};
    const level = pick(o.level, LEVELS, base.level);
    return {
      table: pick(o.table, ['classic', 'endless', 'shared'], base.table),
      deck: pick(o.deck, ['classic', 'tuned'], base.deck),
      level: LEVELS[Math.min(LEVELS.indexOf(level), LEVELS.indexOf(this.cfg.maxLevel))],
    };
  }
  info(seat) {
    const s = this.s;
    return { t: 'room', code: s.code, seat, host: s.host, started: !!this.game, over: this.over, idle: this.playing ? this.io.now() - s.turnAt : 0, can: CAN, open: !!s.open, opts: s.opts, seats: s.seats.map((x) => ({ name: x.name, kind: x.kind, color: x.color, online: x.kind === 'bot' || !!x.conn })) };
  }
  // ---- the public Open games list ----
  // This room's entry in the list, or null if it doesn't belong there: only an open game that is
  // waiting, has a free seat and has a person actually there. No names: a label made from the code.
  listing() {
    const s = this.s;
    if (!s.created || !s.open || this.game || s.seats.length >= 4 || !s.seats.some((x) => x.kind !== 'bot' && x.conn)) return null;
    return { code: s.code, label: label(s.code), seats: s.seats.map((x) => ({ color: x.color, kind: x.kind === 'bot' ? 'bot' : 'human' })), opts: { table: s.opts.table, deck: s.opts.deck } };
  }
  // What the host should tell the lobby now: { set: entry }, { drop: true }, or null for nothing.
  // `again` re-sends an unchanged entry (a keep-alive: the lobby forgets entries it doesn't hear about).
  listingUpdate(again) {
    const e = this.listing();
    const j = e ? JSON.stringify(e) : null;
    if (j === (this.s.listed || null) && !(again && e)) return null;
    this.s.listed = j;
    return e ? { set: e } : { drop: true };
  }
  banned(conn) {
    const s = this.s;
    const now = this.io.now();
    s.bans = (s.bans || []).filter((b) => b.until > now);
    const a = this.io.addr ? this.io.addr(conn) : '';
    return !!a && s.bans.some((b) => b.addr === a);
  }

  // What one seat is allowed to see: everyone else's hand and the deck are hidden.
  view(seat) {
    const g = this.game;
    const p = LP.packGame(g);
    p.rng = 0;
    p.deck = new Array(g.deck.length).fill(0);
    // card ids follow the order the deck was built in, so an id gives the card away:
    // only the player who drew a card is told which one it was
    p.drawn = g.turn === seat ? g.drawn : null;
    p.players = p.players.map((pl, i) => ({
      name: pl.name,
      color: pl.color,
      kind: i === seat ? 'human' : this.s.seats[i].kind === 'bot' ? 'bot' : 'remote',
      away: this.s.seats[i].kind !== 'bot' && !this.s.seats[i].conn,
      wrenches: pl.wrenches,
      board: pl.board,
      hand: i === seat ? pl.hand : pl.hand.map((_, k) => ({ id: 'hidden' + i + '_' + k, kind: 'hidden' })),
    }));
    return p;
  }
  broadcast(ev) {
    const now = (this.s.touched = this.io.now());
    if (this.playing && this.s.turnNo !== this.game.turns) {
      this.s.turnNo = this.game.turns;
      this.s.turnAt = now; // when this turn began
    }
    this.s.seats.forEach((x, i) => {
      if (!x.conn) return;
      this.io.send(x.conn, this.info(i));
      // someone who joined after the game ended isn't in it: they wait for the next one
      if (this.game && i < this.game.players.length) this.io.send(x.conn, { t: 'state', game: this.view(i), ev: ev || null });
    });
    if (!this.game) this.schedule(); // seats being held in the waiting room
  }
  fixHost() {
    const s = this.s;
    const ok = s.seats[s.host] && s.seats[s.host].kind !== 'bot' && (s.seats[s.host].conn || !this.game); // in the waiting room a dropped host keeps the role while their seat is held
    if (ok) return;
    let h = s.seats.findIndex((x) => x.kind !== 'bot' && x.conn);
    if (h < 0) h = s.seats.findIndex((x) => x.kind !== 'bot');
    s.host = Math.max(0, h);
  }

  // ---- the waiting room: a dropped player's seat is held for a while ----
  holdUntil(x) {
    return (x.leftAt || 0) + (this.s.seats.some((y) => y.conn) ? this.cfg.holdMs : this.cfg.aloneMs);
  }
  // Someone is about to arrive. If nobody was here, the seats being held get their time afresh, so
  // the first friend to open the link doesn't cost the host (still in their messages app) the seat.
  arriving() {
    if (this.game || this.s.seats.some((x) => x.conn)) return;
    for (const x of this.s.seats) if (x.kind !== 'bot') x.leftAt = this.io.now();
  }
  expireSeats() {
    const s = this.s;
    const now = this.io.now();
    const keep = s.seats.filter((x) => x.kind === 'bot' || x.conn || this.holdUntil(x) > now);
    if (keep.length === s.seats.length) return false;
    const host = s.seats[s.host];
    s.seats = keep;
    s.host = keep.indexOf(host);
    if (!this.empty) this.fixHost();
    return true;
  }
  // After a game: back to the waiting room with everyone still seated, so friends can join and the
  // host can change the table. Seats a computer took over from someone who left are freed.
  toLobby() {
    const s = this.s;
    const host = s.seats[s.host];
    this.game = null;
    this.job = null;
    s.seats = s.seats.filter((x) => !x.left);
    for (const x of s.seats) if (x.kind !== 'bot' && !x.conn) x.leftAt = this.io.now();
    s.host = Math.max(0, s.seats.indexOf(host));
    this.fixHost();
    this.broadcast(null);
  }

  // ---- game flow ----
  start() {
    const s = this.s;
    const n = s.seats.length;
    this.game = LP.newGame({ players: s.seats.map((x) => ({ name: x.name, color: x.color, kind: x.kind === 'bot' ? 'bot' : 'human' })), table: s.opts.table, deck: s.opts.deck, first: s.played % n });
    this.game.level = s.opts.level;
    s.turnNo = null;
    s.played++;
    this.broadcast(null);
    this.schedule();
  }
  // Whose move is it, and does the server need to make it?
  schedule() {
    const g = this.game;
    if (!g) {
      const due = this.s.seats.filter((x) => x.kind !== 'bot' && !x.conn).map((x) => this.holdUntil(x));
      return this.io.timer(due.length ? Math.max(0, Math.min(...due) - this.io.now()) : null);
    }
    if (g.phase === 'over' || !this.s.seats.some((x) => x.conn)) return this.io.timer(null); // nobody here: the game waits
    const x = this.s.seats[g.turn];
    if (x.kind === 'bot') {
      if (this.sliced()) this.think();
      return this.io.timer(g.phase === 'wrenchDiscard' ? Math.min(450, this.cfg.botMs) : this.cfg.botMs);
    }
    if (!x.conn) return this.io.timer(Math.max(this.cfg.botMs, this.cfg.awayMs - (this.io.now() - (x.leftAt || 0))));
    // a player who is here: nothing to do, except look in on a connection that may have died silently
    const seen = this.seen(x.conn);
    this.io.timer(seen == null ? null : Math.max(1000, seen + this.cfg.deadMs - this.io.now()));
  }
  seen(conn) {
    return this.io.seen ? this.io.seen(conn) : null;
  }
  // Returns 'quiet' when nothing in the room changed.
  onTimer() {
    const g = this.game;
    if (!g) {
      if (this.expireSeats()) return this.broadcast(null);
      this.schedule();
      return 'quiet';
    }
    if (g.phase === 'over') return 'quiet';
    const p = g.turn;
    const x = this.s.seats[p];
    if (x.kind !== 'bot' && x.conn) {
      const seen = this.seen(x.conn);
      if (seen != null && this.io.now() - seen >= this.cfg.deadMs) {
        // silent for too long: the connection is dead. They have been away since then.
        const conn = x.conn;
        this.onClose(conn, false, seen);
        return this.io.close(conn);
      }
      this.schedule(); // they came back, or are taking their time
      return 'quiet';
    }
    const level = x.kind === 'bot' ? this.s.opts.level : 'normal';
    if (x.kind === 'bot' && this.sliced()) {
      const j = this.job && this.job.seq === g.seq && this.job.p === p ? this.job : null;
      if (j && !j.search.done && !j.late && j.ticks > 0) {
        // the search is under way but not finished: give it a little longer, once
        j.late = true;
        return this.io.timer(this.cfg.thinkMs);
      }
      // finished, or out of time: the best move found so far; with nothing to go on, a Normal move
      return this.botMove(p, (j && j.search.best()) || this.bot('normal').chooseMove(g, p));
    }
    this.botMove(p, this.bot(level).chooseMove(g, p));
  }
  bot(level) {
    return this.bots[level] || (this.bots[level] = B.forLevel(level));
  }
  botMove(p, m, cover) {
    const g = this.game;
    let r = LP.applyMove(g, p, m);
    if (!r.ok) {
      m = g.players[p].hand.length ? { type: 'discard', cardId: g.players[p].hand[0].id } : { type: 'pass' };
      r = LP.applyMove(g, p, m);
    }
    this.job = null;
    this.broadcast(cover ? { p, move: m, cover: true } : { p, move: m });
    this.schedule();
  }

  // ---- a Hard computer, thinking a piece at a time ----
  // Hard looks ahead by playing out a few hundred futures: far more work than a host like the
  // Cloudflare Worker allows in one event. So the search is cut into small pieces, and each piece
  // runs when a "tick" message arrives. The room asks one player's page to send the ticks: they
  // carry no information (the page learns nothing and decides nothing), they are only a reason
  // for the host to run again. If the ticks never come, the computer plays a Normal move instead.
  sliced() {
    return this.cfg.slice > 0 && this.s.opts.level === 'hard';
  }
  think() {
    const g = this.game;
    const p = g.turn;
    if (this.job && this.job.seq === g.seq && this.job.p === p) {
      // already on it; if whoever was sending the ticks has gone, ask someone who is here
      if (!this.s.seats.some((x) => x.conn && x.conn === this.job.to)) this.askTicks();
      return;
    }
    const search = this.bot('hard').start(g, p);
    // a move on the shared table costs about twice one on a table of your own
    const per = this.cfg.slice * (g.table === 'shared' ? 1 : 2);
    this.job = { seq: g.seq, p, search, per, asked: search.done ? 0 : Math.ceil(search.units / per) + 2, ticks: 0, late: false, to: null };
    this.askTicks();
  }
  askTicks() {
    const j = this.job;
    if (!j || j.search.done || j.ticks >= j.asked) return;
    const s = this.s;
    const host = s.seats[s.host];
    const who = host && host.kind !== 'bot' && host.conn ? host : s.seats.find((x) => x.kind !== 'bot' && x.conn);
    j.to = who ? who.conn : null;
    if (who) this.io.send(who.conn, { t: 'think', n: j.asked - j.ticks });
  }
  onTick(conn) {
    const j = this.job;
    const g = this.game;
    if (!j || !g || g.phase === 'over' || j.seq !== g.seq || j.p !== g.turn || j.search.done || j.ticks >= j.asked || this.seatOf(conn) < 0) return 'quiet';
    j.ticks++;
    if (!j.search.step(j.per) || !j.late) return 'quiet'; // not finished, or finished early: the timer makes the move
    this.botMove(j.p, j.search.best()); // finished after its pause was already up: move now
  }

  // ---- messages ----
  onMessage(conn, msg) {
    const s = this.s;
    const io = this.io;
    const fail = (text) => io.send(conn, { t: 'error', text });
    // Returning 'quiet' tells the host that nothing in the room changed, so there is nothing to save.
    if (msg.t === 'tick') return this.onTick(conn);
    let seat = this.seatOf(conn);

    if (msg.t === 'create') {
      if (s.created) return fail('That game already exists.');
      s.created = true;
      s.opts = this.opts(msg.opts, { table: 'endless', deck: 'tuned', level: 'normal' });
      const token = io.token();
      s.seats.push({ name: this.cleanName(msg.name, 'Player 1'), kind: 'human', color: this.colorFor(msg.color), conn, token });
      io.send(conn, { t: 'joined', code: s.code, token });
      return this.broadcast(null);
    }
    if (msg.t === 'peek') {
      // a look at the game before joining (an invite link): seats nobody, changes nothing
      if (seat >= 0) return 'quiet';
      const why = !s.created ? 'gone' : this.playing ? 'started' : s.seats.length >= 4 ? 'full' : null;
      io.send(conn, { t: 'peek', code: s.code, ok: !why, why, label: label(s.code), seats: s.created ? s.seats.length : 0, opts: s.created ? { table: s.opts.table, deck: s.opts.deck } : null });
      return 'quiet';
    }
    if (msg.t === 'join' || msg.t === 'resume') {
      if (!s.created) return io.send(conn, { t: 'gone', text: "That game code doesn't exist (or the game has ended)." });
      if (seat >= 0) return;
      if (msg.token) {
        const k = s.seats.findIndex((x) => x.kind !== 'bot' && x.token && x.token === msg.token);
        if (k >= 0) {
          const old = s.seats[k].conn;
          if (old && old !== conn) {
            io.send(old, { t: 'gone', text: 'This game was opened somewhere else.' });
            io.close(old);
          }
          this.arriving();
          s.seats[k].conn = conn;
          io.send(conn, { t: 'joined', code: s.code, token: msg.token });
          this.fixHost();
          this.broadcast(null);
          return this.schedule();
        }
        if (msg.t === 'resume') return io.send(conn, { t: 'gone', text: 'Your seat in that game is gone.' });
      }
      if (this.playing) return fail('That game has already started.'); // after a game ends, you can join for the next one
      if (s.seats.length >= 4) return fail('That game is full.');
      if (s.open && this.banned(conn)) return fail('The host removed you from this game.');
      this.arriving();
      const token = io.token();
      s.seats.push({ name: this.cleanName(msg.name, 'Player ' + (s.seats.length + 1)), kind: 'human', color: this.colorFor(msg.color), conn, token });
      io.send(conn, { t: 'joined', code: s.code, token });
      this.fixHost();
      return this.broadcast(null);
    }
    if (seat < 0) return fail('Join a game first.');
    const isHost = seat === s.host;

    if (msg.t === 'open' && isHost && !this.game) {
      // list the game in Open games, or take it off
      if (!!msg.on === !!s.open) return 'quiet';
      s.open = !!msg.on;
      return this.broadcast(null);
    }
    if (msg.t === 'here') return s.open && !this.game ? 'relist' : 'quiet'; // the host's page, keeping a listed game in the list
    if (msg.t === 'opts' && isHost && !this.game) {
      s.opts = this.opts(msg.opts, s.opts);
      return this.broadcast(null);
    }
    if (msg.t === 'addbot' && isHost && !this.game) {
      if (s.seats.length >= 4) return fail('The table is full.');
      s.seats.push({ name: this.cleanName(BOT_NAMES[s.seats.filter((x) => x.kind === 'bot').length % 3], 'Computer'), kind: 'bot', color: this.colorFor(null) });
      return this.broadcast(null);
    }
    if (msg.t === 'lobby' && isHost) {
      if (!this.over) return;
      return this.toLobby();
    }
    if (msg.t === 'color') {
      // your own seat, or (for the host) a computer's. Not while a game is being played.
      const k = msg.seat == null ? seat : msg.seat | 0;
      const x = s.seats[k];
      if (!x || (k !== seat && !(isHost && x.kind === 'bot'))) return fail("You can't change that player's color.");
      if (this.game && this.game.phase !== 'over') return fail('Colors can be changed between games.');
      const c = LP.COLORS.find((y) => y.id === msg.color);
      if (!c) return fail('Pick one of the colors shown.');
      if (x.color === c.id) return 'quiet';
      const owner = s.seats.find((y) => y !== x && y.color === c.id);
      if (owner) {
        this.io.send(conn, this.info(seat)); // their picker may be out of date: send the real picks
        return fail(`${owner.name} already has ${c.name.toLowerCase()}.`);
      }
      x.color = c.id;
      if (this.game && this.game.players[k]) this.game.players[k].color = c.id; // the finished game's table shows it too
      return this.broadcast(null);
    }
    if (msg.t === 'remove' && isHost && !this.game) {
      const k = msg.seat | 0;
      const x = s.seats[k];
      if (!x || k === s.host) return;
      if (x.conn) {
        const a = s.open && io.addr ? io.addr(x.conn) : '';
        if (a) s.bans = (s.bans || []).concat({ addr: a, until: io.now() + BAN_MS }).slice(-20);
        io.send(x.conn, { t: 'gone', text: 'The host removed you from the game.' });
        io.close(x.conn);
      }
      const hostConn = s.seats[s.host].conn;
      s.seats.splice(k, 1);
      s.host = Math.max(0, s.seats.findIndex((y) => y.conn === hostConn));
      return this.broadcast(null);
    }
    if ((msg.t === 'start' || msg.t === 'again') && isHost) {
      if (this.game && this.game.phase !== 'over') return;
      if (s.seats.length < 2) return fail('You need at least two players. Add a computer or invite someone.');
      return this.start();
    }
    if (msg.t === 'move') {
      const g = this.game;
      if (!g || g.phase === 'over') return fail('The game is not running.');
      if (g.turn !== seat) return fail("It isn't your turn.");
      const m = msg.move || {};
      const move = { type: String(m.type), cardId: m.cardId == null ? undefined : String(m.cardId), target: m.target == null ? undefined : m.target | 0, i: m.i == null ? undefined : m.i | 0, flip: !!m.flip };
      const r = LP.applyMove(g, seat, move);
      if (!r.ok) return fail(r.reason || "That move isn't allowed.");
      this.broadcast({ p: seat, move });
      return this.schedule();
    }
    if (msg.t === 'nudge' || msg.t === 'cover') {
      // someone is waiting for a player who is connected but not playing
      const g = this.game;
      const x = this.playing ? s.seats[g.turn] : null;
      if (!x || x.kind === 'bot' || !x.conn || g.turn === seat) return 'quiet';
      const idle = io.now() - s.turnAt;
      if (msg.t === 'nudge') {
        if (idle < this.cfg.nudgeMs || io.now() - (this.nudged[conn] || 0) < 10000) return 'quiet';
        this.nudged[conn] = io.now();
        io.send(x.conn, { t: 'nudge', seat });
        return 'quiet';
      }
      if (idle < this.cfg.coverMs) return fail(`Give ${x.name} a little longer.`);
      const p = g.turn;
      const turn = g.turns;
      // using a wrench takes a second step (the discard): finish the whole turn
      for (let k = 0; k < 2 && this.playing && g.turns === turn; k++) this.botMove(p, this.bot('normal').chooseMove(g, p), true);
      return;
    }
    if (msg.t === 'react') {
      // a quick reaction, shown to everyone at the table. One a second per player; nothing is saved.
      const k = msg.k | 0;
      const now = io.now();
      if (k < 0 || k >= REACTIONS || now - (this.reacted[conn] || 0) < 1000) return 'quiet';
      this.reacted[conn] = now;
      for (const x of s.seats) if (x.conn) io.send(x.conn, { t: 'react', seat, k });
      return 'quiet';
    }
    if (msg.t === 'leave') return this.onClose(conn, true);
  }

  // A connection went away. forGood = they chose to leave (not just a dropped connection).
  // `at`: when they were last here, if that was a while ago.
  onClose(conn, forGood, at) {
    const s = this.s;
    delete this.reacted[conn];
    delete this.nudged[conn];
    const seat = this.seatOf(conn);
    if (seat < 0) return;
    const x = s.seats[seat];
    x.conn = null;
    x.leftAt = at || this.io.now();
    if (forGood && (!this.game || seat >= this.game.players.length)) {
      // not in a game: the seat is simply freed. (If the connection just dropped, it is held.)
      const host = s.seats[s.host];
      s.seats.splice(seat, 1);
      s.host = s.seats.indexOf(host);
    } else if (forGood) {
      x.left = true; // a computer's seat only until the table goes back to the waiting room
      x.kind = 'bot'; // mid-game: a computer takes the seat for the rest of the game
      x.token = null;
    }
    if (this.empty) return this.io.timer(null);
    this.fixHost();
    this.broadcast(null);
    this.schedule();
    if (this.job && this.job.to === conn) this.askTicks(); // they were helping a computer think: ask someone else
  }
}

module.exports = { Room, label };
