/* Leaky Pipes on Cloudflare Workers.
 *
 * - The Worker (default export) serves the game page, and routes each WebSocket to the
 *   Durable Object for its room. A room's 4-letter code is the object's name.
 * - GameRoom (a Durable Object) is one room. It uses the same room logic as the Node server
 *   (server/room.js). What differs is the plumbing:
 *     sockets   WebSocket Hibernation API, so an idle room can be evicted from memory while
 *               its sockets stay open; each socket carries its connection id as a tag
 *     state     saved to the object's storage after every message (one write), reloaded on wake-up
 *     timers    one alarm per room: the next computer move, or a clean-up when idle
 * - Lobby (a second Durable Object class, one instance) is the public list of open games. Rooms
 *   tell it when their entry changes, over RPC; pages looking at the list keep a socket to it.
 *   The list logic is server/lobby.js, shared with the Node server.
 *
 * Guards against abuse (the page is public, so anyone can open sockets to it):
 *     Worker    per-address limits on new connections and on new games (Rate Limiting bindings)
 *     room      a cap on sockets per room, a per-socket message flood guard, no socket kept for
 *               a game code that doesn't exist, and a short deadline to actually create a game
 */
import { DurableObject } from 'cloudflare:workers';
import roomModule from '../server/room.js';
import lobbyModule from '../server/lobby.js';

const { Room } = roomModule;
const LobbyList = lobbyModule.Lobby;
const MAX_WATCHERS = 500; // pages watching the Open games list at once
const IDLE_MS = 2 * 60 * 60 * 1000;
const CLAIM_MS = 60 * 1000; // a new room's socket must send "create" within this long
const MAX_SOCKETS = 12; // per room: four seats, plus reconnects that overlap the socket they replace
const FLOOD_N = 40; // messages allowed per socket ...
const FLOOD_MS = 10 * 1000; // ... in this window (same guard as the Node server)
const TICK = '{"t":"tick"}'; // exactly what the page sends, so a tick is recognised without parsing
const TICK_N = 6000; // ticks allowed per socket per window: a four-player game with three computers needs about 1000 a round
// The page's check that its connection is alive. The platform answers it without waking the room,
// and remembers when it last did, which is how a phone that went silent is noticed.
const PING = '{"t":"ping"}';
const PONG = '{"t":"pong"}';
const NO_ROOM = "That game code doesn't exist (or the game has ended).";

// Answer a WebSocket request with one message and a close, without keeping the socket.
// (A plain HTTP error can't carry text to the page: browsers hide why a WebSocket failed.)
function refuse(text) {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].send(JSON.stringify({ t: 'gone', text }));
  pair[1].close(1000, 'bye');
  return new Response(null, { status: 101, webSocket: pair[0] });
}
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ';
const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => ALPHABET[b % ALPHABET.length]).join('');

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    this.room = null;
    this.want = null; // timer the room asked for during this event (ms), or null
    // message counts per socket. Kept in memory only: a room is evicted from memory only after
    // its sockets have gone quiet, and a quiet socket's count would have reset anyway.
    this.rate = new Map();
    this.alarmAt = null; // set by load()
    this.again = false; // the last message was a keep-alive for this room's Open games entry
    this.kind = 'idle';
    this.at = 0;
  }

  io() {
    return {
      send: (conn, msg) => {
        for (const ws of this.ctx.getWebSockets(conn)) {
          try {
            ws.send(JSON.stringify(msg));
          } catch (e) {
            /* socket already gone */
          }
        }
      },
      close: (conn) => {
        for (const ws of this.ctx.getWebSockets(conn)) {
          try {
            ws.close(1000, 'bye');
          } catch (e) {
            /* socket already gone */
          }
        }
      },
      timer: (ms) => {
        this.want = ms;
      },
      now: () => Date.now(),
      token: () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''),
      // when this socket last sent a ping; null for an older page, which never does
      seen: (conn) => {
        const ws = this.ctx.getWebSockets(conn)[0];
        const at = ws && this.ctx.getWebSocketAutoResponseTimestamp(ws);
        return at ? at.getTime() : null;
      },
      // the address a socket came from (kept with the socket), to keep a removed player out of an open game
      addr: (conn) => {
        for (const ws of this.ctx.getWebSockets(conn)) {
          const a = ws.deserializeAttachment();
          if (a && a.ip) return a.ip;
        }
        return '';
      },
    };
  }
  cfg() {
    return {
      botMs: +this.env.BOT_MS || 900,
      awayMs: +this.env.AWAY_MS || 30000,
      maxLevel: this.env.MAX_LEVEL || 'normal',
      // Hard is far too much work for one event here, so it runs a few units per "tick" message
      slice: +this.env.HARD_SLICE || 2,
      thinkMs: +this.env.THINK_MS || 2600,
      // undefined ones keep the room's own defaults (server/room.js); settable for tests
      ...Object.fromEntries(Object.entries({ holdMs: 'HOLD_MS', aloneMs: 'ALONE_MS', nudgeMs: 'NUDGE_MS', coverMs: 'COVER_MS', deadMs: 'DEAD_MS' }).filter(([, v]) => this.env[v]).map(([k, v]) => [k, +this.env[v]])),
    };
  }
  idleMs() {
    return +this.env.IDLE_MS || IDLE_MS; // settable so a test doesn't have to wait two hours
  }
  connOf(ws) {
    const a = ws.deserializeAttachment();
    return a && a.id;
  }

  // Bring the room into memory (first event after creation, or after hibernation).
  async load(code) {
    if (this.room) return;
    const saved = await this.ctx.storage.get('room');
    // { v: 2, room, kind, at }; a room saved by an earlier version is the room itself
    const data = saved && saved.v === 2 ? saved.room : saved;
    this.room = data ? Room.load(this.io(), data, this.cfg()) : new Room(this.io(), code || 'XXXX', this.cfg());
    this.room.reconcile(this.ctx.getWebSockets().map((ws) => this.connOf(ws)));
    this.alarmAt = await this.ctx.storage.getAlarm(); // when the pending alarm fires, or null
    this.kind = saved && saved.v === 2 ? saved.kind : (await this.ctx.storage.get('alarm')) || 'idle';
    this.at = (saved && saved.at) || Date.now(); // last time anything happened here
  }
  // Save the room: one write. The alarm is only touched when it has to be:
  //   - the room wants a timer (a computer's move, or cover for someone away): set it
  //   - no alarm is pending at all: set the idle clean-up
  // An alarm that is already pending is left alone. If it turns out to be stale when it fires
  // (the player came back; the room was used since), alarm() sorts that out then.
  // Tell the lobby about a change to this room's Open games entry ({set}, {drop} or null).
  // A failure only costs the list: the room carries on, and the next keep-alive tries again.
  async tellLobby(u) {
    if (!u || !this.env.LOBBY) return;
    try {
      const lobby = this.env.LOBBY.get(this.env.LOBBY.idFromName('main'));
      if (u.set) await lobby.set(this.room.s.code, u.set);
      else await lobby.drop(this.room.s.code);
    } catch (e) {
      console.error('lobby', e && e.message);
    }
  }
  async flush() {
    const r = this.room;
    if (r.empty) {
      if (r.s.created) {
        if (r.s.listed) await this.tellLobby({ drop: true });
        // everyone has left: forget the game, and drop any socket that never took a seat
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        this.alarmAt = null;
        this.room = new Room(this.io(), r.s.code, this.cfg());
        for (const ws of this.ctx.getWebSockets()) {
          try {
            ws.close(1000, 'bye');
          } catch (e) {
            /* already closed */
          }
        }
      }
      this.want = null;
      return;
    }
    const now = Date.now();
    this.at = now;
    if (this.want != null) await this.arm('move', now + this.want);
    else if (this.alarmAt == null) await this.arm('idle', now + this.idleMs());
    this.want = null;
    await this.tellLobby(r.listingUpdate(this.again));
    this.again = false;
    await this.ctx.storage.put('room', { v: 2, room: r.save(), kind: this.kind, at: now });
  }
  async arm(kind, when) {
    this.kind = kind;
    this.alarmAt = when;
    await this.ctx.storage.setAlarm(when);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const code = url.searchParams.get('code');
    const create = !!url.searchParams.get('create');
    await this.load(code);
    if (create && this.room.s.created) return new Response('taken', { status: 409 });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    if (!create && !this.room.s.created) return refuse(NO_ROOM);
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS) return new Response('Too many connections to this game', { status: 429 });
    const pair = new WebSocketPair();
    const id = crypto.randomUUID();
    this.ctx.acceptWebSocket(pair[1], [id]);
    pair[1].serializeAttachment({ id, ip: request.headers.get('cf-connecting-ip') || '' });
    if (!this.room.s.created) {
      // nothing is stored for this room yet. If "create" never arrives, the alarm closes the socket.
      await this.arm('idle', Date.now() + (+this.env.CLAIM_MS || CLAIM_MS));
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // How far over the limit `key` is: 0 while it has sent at most `max` messages within FLOOD_MS,
  // then 1 for the first message past it, 2 for the next, and so on.
  flooding(key, max) {
    const now = Date.now();
    let r = this.rate.get(key);
    if (!r || now - r.t0 > FLOOD_MS) this.rate.set(key, (r = { t0: now, n: 0 }));
    return Math.max(0, ++r.n - max);
  }

  async webSocketMessage(ws, data) {
    const conn = this.connOf(ws);
    // "tick" messages drive a Hard computer's thinking (see server/room.js): several hundred can
    // arrive for one move, so they have their own, looser limit, and most of them save nothing.
    if (data === TICK) {
      if (this.flooding(conn + ':tick', TICK_N) > 0) return;
      await this.load();
      this.want = null;
      if (this.room.onMessage(conn, { t: 'tick' }) === 'quiet') return;
      return this.flush(); // that tick finished the search and the computer moved
    }
    const over = this.flooding(conn, FLOOD_N);
    if (over) {
      // drop the socket once; anything still in flight behind it is ignored without touching storage
      if (over > 1) return;
      await this.gone(ws); // frees the seat's connection; the player can come back with their token
      this.rate.set(conn, { t0: Date.now(), n: FLOOD_N + 1 });
      try {
        ws.close(1008, 'Too many messages');
      } catch (e) {
        /* already closed */
      }
      return;
    }
    if (typeof data !== 'string' || data.length > 16 * 1024) return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch (e) {
      return;
    }
    if (!msg || typeof msg !== 'object' || msg.t === 'tick') return;
    await this.load();
    this.want = null;
    this.room.schedule(); // start from the timer the room currently needs
    const res = this.room.onMessage(conn, msg);
    if (res === 'quiet') {
      this.want = null; // e.g. a reaction: passed on, nothing to save
      return;
    }
    this.again = res === 'relist'; // the host's page keeping the game in Open games
    await this.flush();
  }
  async webSocketClose(ws, code) {
    await this.gone(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch (e) {
      /* already closed */
    }
  }
  async webSocketError(ws) {
    await this.gone(ws);
  }
  async gone(ws) {
    this.rate.delete(this.connOf(ws));
    this.rate.delete(this.connOf(ws) + ':tick');
    await this.load();
    this.want = null;
    this.room.schedule();
    this.room.onClose(this.connOf(ws), false);
    await this.flush();
  }

  async alarm() {
    await this.load();
    this.alarmAt = null; // the alarm that was pending is this one
    const r = this.room;
    const idleFor = Date.now() - this.at;
    const unused = idleFor >= this.idleMs() - 1000;
    if (!r.empty && this.kind === 'idle' && !unused) {
      // the room has been used since this clean-up was set: look again when it would be due
      return this.arm('idle', this.at + this.idleMs());
    }
    if (unused || r.empty) {
      // nothing happened for two hours (or the room was never created): close up
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(1000, 'idle');
        } catch (e) {
          /* already closed */
        }
      }
      if (r.s.listed) await this.tellLobby({ drop: true });
      await this.ctx.storage.deleteAll();
      this.room = null;
      this.rate.clear();
      return;
    }
    this.want = null;
    const res = r.onTimer();
    if (this.want == null) r.schedule();
    if (res === 'quiet') {
      // nothing changed (a player taking their time): look again later, without counting this as use
      const idleAt = this.at + this.idleMs();
      const next = this.want == null ? Infinity : Date.now() + this.want;
      this.want = null;
      return this.arm(next < idleAt ? 'move' : 'idle', Math.min(next, idleAt));
    }
    await this.flush();
  }
}

// The public list of open games: one instance, named 'main'.
//   rooms call set(code, entry) / drop(code) over RPC when their entry changes (and set again as a
//   keep-alive while listed); entries nobody refreshes expire (LOBBY_TTL_MS, 3 minutes by default)
//   pages open /ws?lobby=1, send {t:'watch'}, and get {t:'rooms'} now and after every change
// Sockets use the Hibernation API, so a list nobody changes costs nothing while people look at it.
// Entries are saved when they change, not on keep-alives; after a restart they count as just seen.
export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.list = null;
    this.alarmAt = null;
    this.rate = new Map();
  }
  async ready() {
    if (this.list) return this.list;
    const list = new LobbyList(() => Date.now(), { ttlMs: +this.env.LOBBY_TTL_MS || undefined });
    list.load(await this.ctx.storage.get('entries'));
    list.dirty(); // what watchers have been shown
    this.alarmAt = await this.ctx.storage.getAlarm();
    this.list = list;
    await this.arm();
    return list;
  }
  // an alarm for the next expiry; one already pending is early enough (keep-alives only push expiry later)
  async arm() {
    const t = this.list.nextExpiry();
    if (t == null || this.alarmAt != null) return;
    this.alarmAt = t + 100;
    await this.ctx.storage.setAlarm(this.alarmAt);
  }
  async save() {
    await this.ctx.storage.put('entries', this.list.save());
  }
  push() {
    const msg = JSON.stringify(this.list.view());
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch (e) {
        /* already gone */
      }
    }
  }
  async set(code, entry) {
    const list = await this.ready();
    const had = list.entries.get(String(code));
    const before = had ? had.json : null;
    const shown = list.set(code, entry);
    const now = list.entries.get(String(code));
    if ((now ? now.json : null) !== before) await this.save();
    if (shown) this.push();
    await this.arm();
  }
  async drop(code) {
    const list = await this.ready();
    const had = list.entries.has(String(code));
    const shown = list.drop(code);
    if (had) await this.save();
    if (shown) this.push();
  }
  async alarm() {
    const list = await this.ready();
    this.alarmAt = null;
    const n = list.size;
    const shown = list.sweep();
    if (list.size !== n) await this.save();
    if (shown) this.push();
    await this.arm();
  }
  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    if (this.ctx.getWebSockets().length >= MAX_WATCHERS) {
      const pair = new WebSocketPair();
      pair[1].accept();
      pair[1].send(JSON.stringify({ t: 'error', text: 'The list of open games is busy. Try again later.' }));
      pair[1].close(1000, 'busy');
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const pair = new WebSocketPair();
    const id = crypto.randomUUID();
    this.ctx.acceptWebSocket(pair[1], [id]);
    pair[1].serializeAttachment({ id });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async webSocketMessage(ws, data) {
    // the only message is "watch"; anything else, or too many, closes the socket
    const a = ws.deserializeAttachment() || {};
    const now = Date.now();
    let r = this.rate.get(a.id);
    if (!r || now - r.t0 > FLOOD_MS) this.rate.set(a.id, (r = { t0: now, n: 0 }));
    if (++r.n > 10 || typeof data !== 'string' || data.length > 200) {
      this.rate.delete(a.id);
      try {
        ws.close(1008, 'Too many messages');
      } catch (e) {
        /* already closed */
      }
      return;
    }
    let msg = null;
    try {
      msg = JSON.parse(data);
    } catch (e) {
      /* ignored */
    }
    if (!msg || msg.t !== 'watch') return;
    const list = await this.ready();
    ws.send(JSON.stringify(list.view()));
  }
  async webSocketClose(ws, code) {
    this.rate.delete((ws.deserializeAttachment() || {}).id);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch (e) {
      /* already closed */
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return Response.json({ ok: true });
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
      // Limits are counted per network address. Many people can share one address (a school,
      // a phone network), so they are set well above what a household of players needs and are
      // only there to stop a script. Counts are approximate and kept per Cloudflare location.
      const who = request.headers.get('cf-connecting-ip') || 'unknown';
      const creating = !!url.searchParams.get('create');
      if (env.CONNECT_LIMIT && !(await env.CONNECT_LIMIT.limit({ key: who })).success) {
        // no message: a player who is reconnecting keeps their seat and simply tries again
        return new Response('Too many connections, try again shortly', { status: 429 });
      }
      if (url.searchParams.get('lobby')) {
        // the Open games list
        if (!env.LOBBY) return refuse('There is no list of open games here.');
        return env.LOBBY.get(env.LOBBY.idFromName('main')).fetch(request);
      }
      if (creating && env.CREATE_LIMIT && !(await env.CREATE_LIMIT.limit({ key: who })).success) {
        return refuse('Too many new games from your network. Try again in a minute.');
      }
      const to = (code, create) => {
        const u = new URL(request.url);
        u.search = '?code=' + code + (create ? '&create=1' : '');
        return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(new Request(u, request));
      };
      if (creating) {
        for (let k = 0; k < 6; k++) {
          const res = await to(randomCode(), true);
          if (res.status !== 409) return res;
        }
        return new Response('No free game codes, try again', { status: 503 });
      }
      const code = (url.searchParams.get('room') || '').toUpperCase().replace(/[^A-Z]/g, '').padEnd(4, 'X').slice(0, 4);
      return to(code, false);
    }
    // the game page, told to use this Worker as its game server
    const res = await env.ASSETS.fetch(request);
    if (!(res.headers.get('content-type') || '').includes('text/html')) return res;
    return new HTMLRewriter()
      .on('head', {
        element(el) {
          el.prepend('<script>window.LEAKY_SERVER = location.origin.replace(/^http/, "ws");</script>', { html: true });
        },
      })
      .transform(res);
  },
};
