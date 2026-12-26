// On the Cloudflare Worker: pings are answered, a player whose phone goes silent on their turn is
// covered by a computer, a dropped host keeps the waiting room, and an unclaimed one is cleaned up.
// node test/cf-heartbeat.js   (starts and stops wrangler dev itself on port 8794)
const { spawn } = require('child_process');
const WebSocket = require('ws');
const PORT = 8794;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function client(query) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws?${query}`);
  const c = { ws, pongs: 0, room: null, turns: 0, turn: -1, gone: null, closed: false };
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.t === 'pong') c.pongs++;
    if (m.t === 'joined') Object.assign(c, { code: m.code, token: m.token });
    if (m.t === 'room') c.room = m;
    if (m.t === 'state') Object.assign(c, { turns: m.game.turns, turn: m.game.turn });
    if (m.t === 'gone') c.gone = m.text;
  });
  ws.on('close', () => (c.closed = true));
  c.send = (m) => ws.send(JSON.stringify(m));
  c.open = new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  return c;
}
(async () => {
  const w = spawn('npx', ['wrangler', 'dev', '--port', PORT, '--var', 'BOT_MS:50', '--var', 'AWAY_MS:500', '--var', 'DEAD_MS:3000', '--var', 'ALONE_MS:4000'], { cwd: __dirname + '/..', stdio: 'ignore', detached: true });
  let failed = 0;
  const check = (ok, what) => { console.log((ok ? '  ok  ' : 'FAIL  ') + what); if (!ok) failed++; };
  const until = async (f, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 5000)) { if (f()) return true; await sleep(50); } return false; };
  try {
    for (let k = 0; k < 60; k++) { await sleep(500); try { if ((await fetch(`http://localhost:${PORT}/health`)).ok) break; } catch (e) { /* not up yet */ } }
    const page = await (await fetch(`http://localhost:${PORT}/`)).text();
    check(/window\.LEAKY_SERVER = location\.origin/.test(page), 'the page is pointed at this server');
    check((await fetch(`http://localhost:${PORT}/sw.js`)).ok && (await fetch(`http://localhost:${PORT}/preview.png`)).ok, 'the other files are served');
    let a = client('create=1');
    await a.open;
    a.send({ t: 'create', name: 'Ann' });
    await until(() => a.room);
    a.ws.terminate();
    await sleep(1000);
    const a2 = client('room=' + a.code);
    await a2.open;
    a2.send({ t: 'resume', code: a.code, token: a.token });
    check(await until(() => a2.room && a2.room.host === a2.room.seat), 'a host who drops, alone, comes back to the same game');
    a = Object.assign(a2, { code: a.code, token: a.token });
    const b = client('room=' + a.code);
    await b.open;
    b.send({ t: 'join', name: 'Bob' });
    await until(() => b.room);
    a.send({ t: 'ping' });
    check(await until(() => a.pongs === 1), 'a ping is answered');
    a.send({ t: 'start' });
    await until(() => b.turn >= 0);
    const [on, off] = a.turn === a.room.seat ? [a, b] : [b, a];
    const keep = setInterval(() => off.send({ t: 'ping' }), 500);
    let alive = setInterval(() => on.send({ t: 'ping' }), 500);
    const t = off.turns;
    await sleep(5000);
    check(off.turns === t && !on.closed, 'a player who is there but thinking is left alone');
    clearInterval(alive);
    check(await until(() => off.turns > t, 9000), 'one who goes silent is covered');
    check(off.room.seats[on.room.seat].online === false, 'and shown as away');
    clearInterval(keep);
    // a waiting room nobody comes back to
    const c = client('create=1');
    await c.open;
    c.send({ t: 'create', name: 'Cy' });
    await until(() => c.room);
    c.ws.terminate();
    await sleep(5500);
    const d = client('room=' + c.code);
    await d.open;
    check(await until(() => /doesn't exist/.test(d.gone || '')), 'an abandoned waiting room is cleaned up');
  } catch (e) { console.log('FAIL  ' + e.message); failed++; }
  try { process.kill(-w.pid, 'SIGTERM'); } catch (e) { /* gone */ }
  await sleep(800);
  console.log(failed ? `\n${failed} failed` : '\nall good');
  process.exit(failed ? 1 : 0);
})();
