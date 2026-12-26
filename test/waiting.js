// Online, around the game itself: the host's connection drops in the waiting room, a friend joins
// between games, the host changes the table, and a player who isn't moving gets nudged and covered.
// node test/waiting.js   (ONLINE_URL=http://localhost:8787/ uses a server that is already running)
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const PORT = 8797;
const URL = process.env.ONLINE_URL || `http://localhost:${PORT}/`;
(async () => {
  const srv = process.env.ONLINE_URL ? { kill() {} } : spawn('node', [__dirname + '/../server/server.js'], { env: Object.assign({}, process.env, { PORT, BOT_MS: 60, NUDGE_MS: 1000, COVER_MS: 2000 }), stdio: 'inherit' });
  await new Promise((r) => setTimeout(r, 700));
  const browser = await chromium.launch();
  let failed = 0;
  const check = (ok, what) => { console.log((ok ? '  ok  ' : 'FAIL  ') + what); if (!ok) failed++; };
  const mk = async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => check(false, 'page error: ' + e.message));
    return page;
  };
  const until = (p, f, a) => p.waitForFunction(f, a, { timeout: 8000 }).then(() => true, () => false);
  const shot = async (p, name) => (await p.waitForTimeout(350), p).screenshot({ path: __dirname + '/../shots/' + name + '.png' });
  const join = async (p, code, name) => { await p.goto(URL + '?room=' + code); await p.fill('#net-name', name); await p.click('[data-act="net-join"]'); };
  // finish the game quickly: every page plays the Normal computer's choice on its turn
  const playOut = async (pages) => {
    for (let k = 0; k < 1500; k++) {
      if (await pages[0].evaluate(() => window.__leaky.game.phase === 'over')) return true;
      for (const p of pages) await p.evaluate(() => { const u = window.__leaky, g = u.game; if (g.phase !== 'over' && g.turn === u.viewer && !u.busy) window.__leakyPlay((window.__b = window.__b || window.LP.bot.makeBot()).chooseMove(g, g.turn)); });
      await new Promise((r) => setTimeout(r, 15));
    }
    return false;
  };
  try {
    const A = await mk(), B = await mk(), C = await mk();
    await A.goto(URL);
    await A.click('[data-act="online"]');
    await A.fill('#net-name', 'Ann');
    await A.click('[data-act="net-create"]');
    await A.waitForSelector('[data-act="net-start"]');
    const code = await A.evaluate(() => window.__leaky.net.code);
    // the host's page goes away (as when a phone switches apps), and a friend opens the link
    await A.goto('about:blank');
    await B.goto(URL + '?room=' + code);
    check(await until(B, () => /1 of 4 seats/.test(document.querySelector('#peekline').textContent)), 'the invite link still works while the host is away');
    await B.fill('#net-name', 'Bo');
    await B.click('[data-act="net-join"]');
    check(await until(B, () => { const n = window.__leaky.net; return n && n.room && n.room.seats.length === 2 && !n.room.seats[0].online; }), 'the host is shown as away');
    await shot(B, 'waiting-away');
    await A.goto(URL);
    check(await until(A, () => { const n = window.__leaky.net; return n && n.room && n.room.host === n.room.seat && n.room.seats.length === 2; }), 'the host comes back to the same seat, still the host');
    // the host changes the table there
    await A.click('[data-table="shared"]');
    check(await until(B, () => /Shared table/.test(document.querySelector('.sheet.online').textContent)), 'the host changes the table in the waiting room');
    await shot(A, 'waiting-host');
    await A.click('[data-act="net-start"]');
    await until(B, () => window.__leaky.game);
    await until(A, () => window.__leaky.game);
    // nobody moves: the one waiting nudges, then has a computer play the turn
    const aFirst = await A.evaluate(() => window.__leaky.game.turn === window.__leaky.viewer);
    const [on, off] = aFirst ? [A, B] : [B, A];
    check(!(await off.$('[data-act="net-nudge"]')), 'no nudge button at first');
    await off.waitForTimeout(1100);
    await off.evaluate(() => { window.__leaky.net.turnAt -= 21000; window.__leakyRender(); });
    await off.click('[data-act="net-nudge"]');
    check(await until(on, () => /waiting for you/.test(document.querySelector('#toast').textContent)), 'the idle player is nudged');
    await off.waitForTimeout(1100);
    await off.evaluate(() => { window.__leaky.net.turnAt -= 45000; window.__leakyRender(); });
    await shot(off, 'waiting-nudge');
    await off.click('[data-act="net-cover"]');
    check(await until(off, () => window.__leaky.game.turn === window.__leaky.viewer), 'a computer plays that turn');
    check(await until(on, () => /computer played your turn/.test(document.querySelector('#toast').textContent)), 'and the idle player is told');
    // a connection that dies without a word: the page notices and comes back
    await off.evaluate(() => { const n = window.__leaky.net; window.__old = n.ws; n.ws.send = () => {}; n.ws.onmessage = null; document.dispatchEvent(new Event('visibilitychange')); });
    check(await off.waitForFunction(() => window.__leaky.net.ws !== window.__old && window.__leaky.net.status === 'open', null, { timeout: 15000 }).then(() => true, () => false), 'a silent connection is replaced');
    check(await playOut([A, B]), 'the game finishes');
    // a friend joins between games and plays the next one
    await join(C, code, 'Cy');
    check(await until(C, () => /next game/.test(document.querySelector('.sheet.online').textContent) && window.__leaky.net.room), 'a friend can join between games');
    await shot(C, 'waiting-next');
    await A.waitForSelector('#overlay.show-over', { timeout: 9000 });
    check(await until(A, () => /Cy will play in the next game/.test(document.querySelector('#overlay').textContent)), 'the others see who joined');
    await shot(A, 'waiting-over');
    await A.click('[data-act="net-lobby"]');
    check(await until(B, () => !window.__leaky.game && document.querySelector('.sheet.online')), 'the host reopens the waiting room for everyone');
    await A.click('[data-table="classic"]');
    await A.click('[data-act="net-start"]');
    check(await until(C, () => window.__leaky.game && window.__leaky.game.players.length === 3 && window.__leaky.game.table === 'classic'), 'the next game has all three, on the new table');
    check(await until(B, () => window.__leaky.game && !window.__leaky.modal), 'and nobody is stuck on a sheet');
  } catch (e) {
    check(false, 'exception: ' + e.message);
  }
  await browser.close();
  srv.kill();
  console.log(failed ? `\n${failed} failed` : '\nall good');
  process.exit(failed ? 1 : 0);
})();
