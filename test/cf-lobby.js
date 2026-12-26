// The Open games list on the Cloudflare Worker: rooms in separate Durable Objects show up in
// the one Lobby object, leave it when they start or empty, expire when their host goes quiet,
// and the list survives a restart of wrangler. Uses a 3-second expiry in place of 3 minutes.
// node test/cf-lobby.js   (starts and stops wrangler dev itself on port 8793)
const { spawn } = require('child_process');
const WebSocket = require('ws');
const PORT = 8793;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const start = async () => {
  const p = spawn('npx', ['wrangler', 'dev', '--port', PORT, '--var', 'LOBBY_TTL_MS:3000'], { cwd: __dirname + '/..', stdio: 'ignore', detached: true });
  for (let k = 0; k < 60; k++) {
    await sleep(500);
    try { if ((await fetch(`http://localhost:${PORT}/health`)).ok) return p; } catch (e) { /* not up yet */ }
  }
  throw new Error('wrangler dev did not start');
};
const stop = async (p) => { try { process.kill(-p.pid, 'SIGTERM'); } catch (e) { /* gone */ } await sleep(1500); };
function client(query) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws?${query}`);
  const c = { ws, code: null, rooms: null, peek: null, errors: [] };
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.t === 'joined') c.code = m.code;
    if (m.t === 'rooms') c.rooms = m.rooms;
    if (m.t === 'peek') c.peek = m;
    if (m.t === 'error') c.errors.push(m.text);
  });
  c.send = (m) => ws.send(JSON.stringify(m));
  c.open = new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  return c;
}
const listed = (w) => (w.rooms || []).map((r) => r.code);
let failed = 0;
const check = (ok, what) => { console.log((ok ? '  ok  ' : 'FAIL  ') + what); if (!ok) failed++; };
const until = async (f, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 5000)) { if (f()) return true; await sleep(100); } return false; };
(async () => {
  let w = await start();
  try {
    const watch = client('lobby=1');
    await watch.open;
    watch.send({ t: 'watch' });
    check(await until(() => watch.rooms), 'a watcher gets the list');
    const a = client('create=1'), b = client('create=1');
    await Promise.all([a.open, b.open]);
    a.send({ t: 'create', name: 'Ann' });
    b.send({ t: 'create', name: 'Bob', opts: { table: 'shared' } });
    await until(() => a.code && b.code);
    check(listed(watch).length === 0, 'private games are not listed');
    a.send({ t: 'open', on: true });
    b.send({ t: 'open', on: true });
    check(await until(() => listed(watch).includes(a.code) && listed(watch).includes(b.code)), 'two rooms in separate objects show up in one list');
    check(!JSON.stringify(watch.rooms).includes('Ann'), 'no names in the list');
    // someone looks at a game, then joins it from the list
    const p = client('room=' + a.code);
    await p.open;
    p.send({ t: 'peek', code: a.code });
    check(await until(() => p.peek) && p.peek.ok && p.peek.seats === 1, 'peek on the Worker');
    p.send({ t: 'join', name: 'Cy' });
    check(await until(() => (watch.rooms.find((r) => r.code === a.code) || {}).seats.length === 2), 'the entry updates when someone joins');
    // starting a game takes it off at once
    a.send({ t: 'start' });
    check(await until(() => !listed(watch).includes(a.code), 2000), 'a started game leaves the list');
    // a quiet host: b sends nothing, so its entry expires; a keep-alive brings it back
    check(await until(() => !listed(watch).includes(b.code), 6000), 'a quiet game expires');
    b.send({ t: 'here' });
    check(await until(() => listed(watch).includes(b.code), 3000), 'a keep-alive lists it again');
    // keep-alives hold it past the expiry time
    for (let k = 0; k < 5; k++) { await sleep(1000); b.send({ t: 'here' }); }
    check(listed(watch).includes(b.code), 'keep-alives keep it listed');
    // the host leaves: gone at once
    b.ws.close();
    check(await until(() => !listed(watch).includes(b.code), 3000), 'an emptied room leaves the list');
    // the list survives a restart; leftovers expire, live games come back with their keep-alive
    const c = client('create=1');
    await c.open;
    c.send({ t: 'create', name: 'Di' });
    await until(() => c.code);
    c.send({ t: 'open', on: true });
    await until(() => listed(watch).includes(c.code));
    await stop(w);
    w = await start();
    const watch2 = client('lobby=1');
    await watch2.open;
    watch2.send({ t: 'watch' });
    check(await until(() => watch2.rooms) && listed(watch2).includes(c.code), 'after a restart the saved list is still there');
    check(await until(() => !listed(watch2).includes(c.code), 6000), 'and a game nobody refreshes expires');
    // a lobby socket that sends rubbish is closed
    let closed = false;
    watch2.ws.on('close', () => (closed = true));
    for (let k = 0; k < 12; k++) watch2.send({ t: 'nonsense' });
    check(await until(() => closed, 3000), 'a flooding watcher is dropped');
  } catch (e) {
    check(false, 'exception: ' + e.message);
  }
  await stop(w);
  console.log(failed ? `${failed} failed` : 'cf lobby ok');
  process.exit(failed ? 1 : 0);
})();
