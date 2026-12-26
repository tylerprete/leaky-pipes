/* The public list of open games ("Open games" on the online sheet).
 *
 * Rooms tell the lobby when their entry changes (room.listingUpdate() in room.js), and the host's
 * page sends a keep-alive while its game is listed. Entries the lobby hasn't heard about for
 * ttlMs are dropped, so a game whose host closed the tab or put the phone to sleep falls off.
 * The list only helps people find a game: joining still goes to the room, which has the final say.
 *
 * Like room.js, this knows nothing about sockets or storage. The host (server.js, or the Lobby
 * Durable Object in cloudflare/worker.js) keeps the watchers and sends them view() whenever
 * set(), drop() or sweep() return true. `now` is a function returning the time in ms.
 */
'use strict';

const DEFAULTS = { ttlMs: 3 * 60 * 1000, maxEntries: 200, show: 10 };

class Lobby {
  constructor(now, cfg) {
    this.now = now;
    this.cfg = Object.assign({}, DEFAULTS, cfg || {});
    this.entries = new Map(); // code -> { entry, json, changed, seen }
    this.shown = null; // JSON of the last view() handed out
  }

  // ---- persistence: entries only. After a reload every entry counts as just seen, so a
  // leftover expires within ttlMs and a live game is refreshed by its next keep-alive.
  save() {
    return [...this.entries.values()].map((x) => ({ entry: x.entry, changed: x.changed }));
  }
  load(list) {
    const now = this.now();
    for (const x of list || []) if (x && x.entry && x.entry.code) this.entries.set(x.entry.code, { entry: x.entry, json: JSON.stringify(x.entry), changed: x.changed || now, seen: now });
  }

  // Add or refresh a game. Returns whether the visible list changed.
  set(code, entry) {
    code = String(code);
    if (!entry || typeof entry !== 'object') return this.drop(code);
    const json = JSON.stringify(entry);
    const now = this.now();
    const had = this.entries.get(code);
    if (had && had.json === json) {
      had.seen = now; // a keep-alive
      return false;
    }
    if (!had && this.entries.size >= this.cfg.maxEntries) return false; // full: the game still works by code
    this.entries.set(code, { entry, json, changed: now, seen: now });
    return this.dirty();
  }
  drop(code) {
    if (!this.entries.delete(String(code))) return false;
    return this.dirty();
  }
  // Forget games not heard from for ttlMs. Returns whether the visible list changed.
  sweep() {
    const old = this.now() - this.cfg.ttlMs;
    let any = false;
    for (const [code, x] of this.entries) {
      if (x.seen <= old) {
        this.entries.delete(code);
        any = true;
      }
    }
    return any && this.dirty();
  }
  // When the next entry would expire (ms since epoch), or null when the list is empty.
  nextExpiry() {
    let t = null;
    for (const x of this.entries.values()) if (t == null || x.seen < t) t = x.seen;
    return t == null ? null : t + this.cfg.ttlMs;
  }
  get size() {
    return this.entries.size;
  }

  // The message watchers get: the most recently changed games first, at most `show` of them.
  view() {
    const rooms = [...this.entries.values()]
      .sort((a, b) => b.changed - a.changed)
      .slice(0, this.cfg.show)
      .map((x) => x.entry);
    return { t: 'rooms', v: 1, rooms };
  }
  dirty() {
    const json = JSON.stringify(this.view());
    if (json === this.shown) return false;
    this.shown = json;
    return true;
  }
}

module.exports = { Lobby };
