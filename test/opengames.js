// Open games and invite links, in browsers against the Node server:
//   - a host lists a game; someone else finds it in Open games and joins; starting takes it off
//   - no names in the list; the host's choice is remembered for the next game
//   - an invite link says what it opens, and says at once when the game is gone or started
//   - a game whose host goes quiet drops off the list (short expiry on a second server)
//   - against a server without the list (NO_LOBBY=1), nothing new shows and joining by code works
// node test/opengames.js      (screenshots go to shots/)
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');
const PORT = 8796, OLD = 8795, QUICK = 8794;
const URL = `http://localhost:${PORT}/`;
const SHOTS = path.join(__dirname, '..', 'shots');
const serve = (port, env) => spawn('node', [path.join(__dirname, '../server/server.js')], { env: Object.assign({}, process.env, { PORT: port, BOT_MS: 60 }, env), stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const srvs = [serve(PORT), serve(OLD, { NO_LOBBY: '1' }), serve(QUICK, { LOBBY_TTL_MS: '1500', SWEEP_MS: '250' })];
  await sleep(800);
  const browser = await chromium.launch();
  const errs = [];
  const fail = (m) => errs.push(m);
  const check = (ok, m) => ok || fail(m);
  const mk = async (vp) => {
    const ctx = await browser.newContext({ viewport: vp || { width: 390, height: 844 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => fail('page error: ' + e.message));
    return page;
  };
  const sheet = async (P, base, name) => {
    await P.goto(base || URL);
    await P.click('[data-act="online"]');
    await P.fill('#net-name', name);
  };
  const create = async (P, base, name) => {
    await sheet(P, base, name);
    await P.click('[data-act="net-create"]');
    await P.waitForSelector('[data-act="net-start"]');
    return P.evaluate(() => window.__leaky.net.code);
  };
  const rowsOf = (P) => P.$$eval('[data-netjoin]', (b) => b.map((x) => x.dataset.netjoin));
  try {
    // ---- a host lists a game
    const A = await mk({ width: 1180, height: 820 });
    const code = await create(A, URL, 'Ann');
    check(await A.$('[data-act="net-open"]'), 'host has the Open to anyone switch');
    check(!(await A.$eval('[data-act="net-open"]', (x) => x.checked)), 'off by default');
    const B = await mk();
    await sheet(B, URL, 'Bo');
    await B.waitForSelector('#opengames h3', { timeout: 4000 }).catch(() => fail('no Open games section'));
    check((await rowsOf(B)).length === 0, 'a private game is not listed');
    check(/No open games/.test(await B.textContent('#opengames')), 'empty state');
    await A.click('.openswitch');
    await B.waitForSelector(`[data-netjoin="${code}"]`, { timeout: 4000 }).catch(() => fail('listed game did not appear'));
    check(await A.$eval('[data-act="net-open"]', (x) => x.checked), 'switch on after the server agrees');
    const text = await B.textContent('#opengames');
    check(!/Ann/.test(text), 'no names in the list: ' + text);
    check(/1 of 4/.test(text) && /Endless table/.test(text), 'row details: ' + text);
    await B.screenshot({ path: path.join(SHOTS, 'opengames-phone.png') });
    await A.screenshot({ path: path.join(SHOTS, 'opengames-host.png') });
    // a third visitor sees it too; Bo joins from the list
    const C = await mk({ width: 1180, height: 820 });
    await sheet(C, URL, 'Cy');
    await C.waitForSelector(`[data-netjoin="${code}"]`, { timeout: 4000 }).catch(() => fail('third visitor did not see the game'));
    await B.click(`[data-netjoin="${code}"]`);
    await B.waitForFunction(() => window.__leaky.net && window.__leaky.net.room && window.__leaky.net.room.seats.length === 2, null, { timeout: 4000 }).catch(() => fail('join from the list failed'));
    await C.waitForFunction((c) => /2 of 4/.test((document.querySelector(`[data-netjoin="${c}"]`) || { closest: () => null }).closest('.opengame').textContent), code, { timeout: 4000 }).catch(() => fail('row did not update to 2 of 4'));
    await C.screenshot({ path: path.join(SHOTS, 'opengames-wide.png') });
    check(/listed in Open games/.test(await B.textContent('#overlay')), 'a guest is told the game is listed');
    check(!(await B.$('[data-act="net-open"]')), 'only the host has the switch');
    // the host starts: the game leaves the list
    await A.click('[data-act="net-start"]');
    await C.waitForFunction((c) => !document.querySelector(`[data-netjoin="${c}"]`), code, { timeout: 4000 }).catch(() => fail('started game stayed listed'));
    // an invite link to the started game says so at once
    const D = await mk();
    await D.goto(URL + '?room=' + code);
    await D.waitForFunction(() => /already started/.test(document.querySelector('#peekline').textContent), null, { timeout: 4000 }).catch(() => fail('invite link to a started game did not say so'));
    check(await D.$('#opengames h3'), 'the invite sheet offers Open games too');
    await D.screenshot({ path: path.join(SHOTS, 'invite-started.png') });
    // and one to a game that doesn't exist
    await D.goto(URL + '?room=QQQQ');
    await D.waitForFunction(() => /doesn.t exist/.test(document.querySelector('#peekline').textContent), null, { timeout: 4000 }).catch(() => fail('invite link to a missing game did not say so'));

    // ---- the host's choice is remembered: Ann's next game is listed straight away
    // (forget the last one before loading: once loaded, the page rejoins it and saves it again)
    await A.evaluate(() => localStorage.removeItem('leaky-pipes-online-v1'));
    await A.goto(URL);
    const code2 = await create(A, URL, 'Ann');
    await C.waitForSelector(`[data-netjoin="${code2}"]`, { timeout: 4000 }).catch(() => fail('remembered choice: next game not listed'));
    // an invite link to a waiting game says what it opens, joins, and drops ?room= from the address
    await D.goto(URL + '?room=' + code2);
    await D.waitForFunction(() => /1 of 4 seats/.test(document.querySelector('#peekline').textContent), null, { timeout: 4000 }).catch(() => fail('invite look-up line missing'));
    await D.screenshot({ path: path.join(SHOTS, 'invite-peek.png') });
    await D.fill('#net-name', 'Di');
    await D.click('[data-act="net-join"]');
    await D.waitForFunction(() => window.__leaky.net && window.__leaky.net.room, null, { timeout: 4000 }).catch(() => fail('invite join failed'));
    check(!/room=/.test(await D.evaluate(() => location.search)), 'address bar still has ?room=');
    // a stale row: the host turns listing off while it's on screen, then someone taps Join anyway
    await A.click('[data-netremove="1"]').catch(() => fail('host could not remove Di'));
    // Di is kept out of the open game for a while (same address)
    await D.waitForFunction(() => !window.__leaky.net, null, { timeout: 4000 }).catch(() => fail('removed player still in'));
    await D.click('[data-act="online"]').catch(() => {});
    await D.fill('#net-name', 'Di');
    await D.waitForSelector(`[data-netjoin="${code2}"]`, { timeout: 4000 });
    await D.click(`[data-netjoin="${code2}"]`);
    await D.waitForFunction(() => /removed you/.test(document.getElementById('toast').textContent), null, { timeout: 4000 }).catch(() => fail('removed player was let back in'));
    await sleep(300);
    check(!(await D.$(`[data-netjoin="${code2}"]`)), 'refused game dropped from the local list');
    await A.click('.openswitch');
    await C.waitForFunction((c) => !document.querySelector(`[data-netjoin="${c}"]`), code2, { timeout: 4000 }).catch(() => fail('turning listing off did not take it off'));

    // ---- a game whose host goes quiet expires (raw socket: no keep-alive)
    const host = new WebSocket(`ws://localhost:${QUICK}/ws?create=1`);
    await new Promise((r) => host.on('open', r));
    host.send(JSON.stringify({ t: 'create', name: 'Q' }));
    await sleep(150);
    host.send(JSON.stringify({ t: 'open', on: true }));
    const E = await mk();
    await sheet(E, `http://localhost:${QUICK}/`, 'Ed');
    await E.waitForSelector('[data-netjoin]', { timeout: 3000 }).catch(() => fail('quick server: game not listed'));
    await E.waitForFunction(() => !document.querySelector('[data-netjoin]'), null, { timeout: 4000 }).catch(() => fail('quiet game did not expire'));
    host.send(JSON.stringify({ t: 'here' }));
    await E.waitForSelector('[data-netjoin]', { timeout: 3000 }).catch(() => fail('keep-alive did not list it again'));
    host.close();
    await E.waitForFunction(() => !document.querySelector('[data-netjoin]'), null, { timeout: 3000 }).catch(() => fail('closed game stayed listed'));

    // ---- a server without the list: nothing new shows, joining by code still works
    const F = await mk(), G = await mk();
    const oldCode = await create(F, `http://localhost:${OLD}/`, 'Fi');
    // (this server still runs today's room code, so it would show the host's switch; a real old
    // server sends no "open" field in room info, and the page shows the switch only when it does)
    await sheet(G, `http://localhost:${OLD}/`, 'Gu');
    await sleep(1200);
    check(!(await G.$('#opengames h3')), 'no Open games section against an old server');
    await G.fill('#net-code', oldCode);
    await G.click('[data-act="net-join"]');
    await G.waitForFunction(() => window.__leaky.net && window.__leaky.net.room && window.__leaky.net.room.seats.length === 2, null, { timeout: 4000 }).catch(() => fail('join by code failed on the old server'));
    // an old server answers a look-up with an error: the invite sheet stays as it was
    const H = await mk();
    await H.routeWebSocket(/\/ws\?room=/, (ws) => ws.onMessage(() => ws.send(JSON.stringify({ t: 'error', text: 'Join a game first.' }))));
    await H.goto(`http://localhost:${OLD}/?room=${oldCode}`);
    await sleep(800);
    check(/Joining game/.test(await H.textContent('#peekline')), 'old server: invite sheet falls back quietly');
    check(!/Join a game first/.test(await H.textContent('#toast')), 'old server: no error shown for the look-up');
  } catch (e) {
    fail('exception: ' + e.message);
  }
  console.log(errs.length ? 'FAILED\n' + errs.join('\n') : 'open games ok');
  await browser.close();
  srvs.forEach((s) => s.kill());
  process.exit(errs.length ? 1 : 0);
})();
