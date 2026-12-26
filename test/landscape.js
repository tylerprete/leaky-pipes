// A phone held sideways: everything fits on the screen at once, for every table and player count,
// and nothing moves when messages appear. Also plays a card by tap and by drag, turns the phone
// mid-game, and opens the reactions in an online game.
// node test/landscape.js        (SHOTS=dir also saves screenshots)
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const PORT = 8803;
const FILE = 'file://' + path.resolve(__dirname, '../docs/index.html');
const SIZES = [[568, 320], [667, 375], [740, 360], [750, 342], [844, 390], [932, 430]];
const PARTS = ['.top', '#chips', '#boardwrap', '#others', '#status', '#hand', '#actions'];
(async () => {
  const srv = spawn('node', [path.join(__dirname, '../server/server.js')], { env: Object.assign({}, process.env, { PORT, BOT_MS: 60 }), stdio: 'ignore' });
  const browser = await chromium.launch();
  const errs = [];
  const check = (ok, m) => ok || errs.push(m);
  const shot = (page, name) => process.env.SHOTS && page.screenshot({ path: path.join(process.env.SHOTS, 'land-' + name + '.png') });
  const mk = async (width, height, url) => {
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errs.push('page error: ' + e.message));
    await page.goto(url || FILE);
    return page;
  };
  const rects = (page) =>
    page.evaluate((parts) => {
      const out = {};
      for (const q of parts) {
        const el = document.querySelector(q);
        const r = el.getBoundingClientRect();
        if (!el.hidden && r.width) out[q] = [r.left, r.top, r.right, r.bottom].map(Math.round);
      }
      return out;
    }, PARTS);
  // every part, card and button is on the screen, and no two parts overlap
  const fits = async (page, name) => {
    const bad = await page.evaluate((parts) => {
      const W = innerWidth, H = innerHeight, out = [];
      const box = (el) => el.getBoundingClientRect();
      const inside = (r) => r.left >= 0 && r.top >= 0 && r.right <= W + 0.5 && r.bottom <= H + 0.5;
      const shown = parts.map((q) => [q, document.querySelector(q)]).filter(([, el]) => !el.hidden && box(el).width);
      for (const [q, el] of shown) if (!inside(box(el))) out.push(q + ' is off the screen');
      for (const el of document.querySelectorAll('.hcard, .actions .btn, .top .ghost, .chip, .panel.mini')) if (!inside(box(el))) out.push(el.className + ' is off the screen');
      for (const [a, x] of shown) for (const [b, y] of shown) {
        const p = box(x), q = box(y);
        if (a < b && Math.min(p.right, q.right) - Math.max(p.left, q.left) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 1) out.push(a + ' overlaps ' + b);
      }
      for (const el of document.querySelectorAll('.actions .btn')) if (el.scrollWidth > el.clientWidth + 1) out.push('label cut off: ' + el.textContent);
      if (document.documentElement.scrollHeight > H || document.documentElement.scrollWidth > W) out.push('the page scrolls');
      const chips = [...document.querySelectorAll('.chips .chip')].map(box);
      const strip = box(document.querySelector('#chips'));
      if (chips.some((r) => r.bottom > strip.bottom + 1 || r.top < strip.top - 1)) out.push('a player chip is cut off');
      return out;
    }, PARTS);
    check(!bad.length, `${name}: ${[...new Set(bad)].join(', ')}`);
  };
  // a game some rounds in, with the player to move and a playable card picked
  const setUp = (page, n, table) =>
    page.evaluate(({ n, table }) => {
      const ui = window.__leaky, LP = window.LP;
      const names = ['Rusty', 'Faucet', 'Gasket'];
      ui.table = table;
      const bot = LP.bot.makeBot();
      for (let tries = 0; tries < 50; tries++) {
        window.__leakyStart([{ name: 'You', kind: 'human' }].concat(names.slice(0, n - 1).map((name) => ({ name, kind: 'bot' }))));
        const g = ui.game;
        ui.gen++; // stop the computers: the test moves them itself
        while ((g.turns < 5 * n || g.turn !== 0) && g.phase !== 'over') LP.applyMove(g, g.turn, bot.chooseMove(g, g.turn));
        if (g.phase === 'over') continue;
        const m = LP.legalMoves(g, 0).find((x) => x.type === 'pipe' && x.target === 0 && !x.flip);
        if (!m) continue;
        Object.assign(ui, { busy: false, viewer: 0, view: 0, vb: null, sel: null, modal: null });
        window.__leakyRender();
        return { cardId: m.cardId, i: m.i };
      }
      return null;
    }, { n, table });
  const placed = (page, i) => page.evaluate((i) => !!window.__leaky.game.players[0].board.cells[i], i);

  try {
    await Promise.all(SIZES.map(async ([w, h]) => {
      const page = await mk(w, h);
      await fits(page, `${w}x${h} setup`);
      for (const table of ['classic', 'endless', 'shared']) for (const n of [2, 3, 4]) {
        const name = `${w}x${h} ${table} ${n}p`;
        const m = await setUp(page, n, table);
        if (!m) { check(false, name + ': no position to test'); continue; }
        await page.waitForTimeout(450);
        await fits(page, name);
        const before = JSON.stringify(await rects(page));
        await page.evaluate((id) => { window.__leaky.sel = id; window.__leaky.since = {}; window.__leakyRender(); }, m.cardId);
        check(JSON.stringify(await rects(page)) === before, name + ': the layout moved when a card was picked');
        const line = await page.$eval('#status .prompt', (el) => el.getBoundingClientRect().height >= 15);
        check(line, name + ': the prompt is squashed');
        await page.evaluate(() => { document.querySelector('#status .prompt').textContent = "Drop it on the orange card to replace Gasket's good pipe, or on a blue slot to add the leak to the end."; });
        check(await page.$eval('#status .prompt', (el) => el.scrollHeight <= el.clientHeight + 1), name + ': the longest prompt is cut off');
        await page.evaluate(() => window.__leakyRender());
        await shot(page, `${w}-${table}-${n}`);
      }
      await page.context().close();
    }));

    // ---- play by tap, then turn the phone and play by drag
    const P = await mk(667, 375);
    let m = await setUp(P, 3, 'classic');
    await P.tap(`[data-card="${m.cardId}"]`);
    await P.waitForTimeout(450);
    await P.tap(`#board .hit[data-i="${m.i}"]`);
    if (await P.$('[data-act="warn-yes"]')) await P.tap('[data-act="warn-yes"]');
    check(await placed(P, m.i), 'tap: the card should be on the table');
    m = await setUp(P, 3, 'classic');
    await P.setViewportSize({ width: 375, height: 667 });
    await P.waitForTimeout(450);
    await fits(P, 'turned upright');
    await P.setViewportSize({ width: 667, height: 375 });
    await P.waitForTimeout(450);
    await fits(P, 'turned sideways again');
    const mid = async (q) => { const b = await (await P.$(q)).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    await P.mouse.move(...(await mid(`[data-card="${m.cardId}"]`)));
    await P.mouse.down();
    await P.mouse.move(300, 200, { steps: 6 });
    await P.waitForTimeout(450);
    await P.mouse.move(...(await mid(`#board .hit[data-i="${m.i}"]`)), { steps: 6 });
    await P.mouse.up();
    if (await P.$('[data-act="warn-yes"]')) await P.tap('[data-act="warn-yes"]');
    check(await placed(P, m.i), 'drag: the card should be on the table');

    // ---- the sheets: every button can be reached
    for (const type of ['setup', 'menu', 'rules', 'pass', 'over']) {
      await P.evaluate((type) => { const ui = window.__leaky; ui.gen++; if (type === 'over') Object.assign(ui.game, { phase: 'over', winner: 1 }); ui.modal = { type }; window.__leakyRender(); }, type);
      await P.waitForTimeout(400); // the sheet slides in
      const b = await P.evaluate(() => {
        const last = [...document.querySelectorAll('#overlay button')].pop();
        last.scrollIntoView({ block: 'nearest' });
        const r = last.getBoundingClientRect();
        return { y: r.top, height: r.height };
      });
      check(b.y >= 0 && b.y + b.height <= 375, `${type} sheet: the last button is out of reach`);
      await shot(P, 'sheet-' + type);
    }

    // ---- the guided first game: every instruction fits
    for (const [w, h] of [[568, 320], [667, 375], [844, 390]]) {
      const L = await mk(w, h);
      await L.tap('[data-act="lesson"]');
      await L.waitForSelector('.coach');
      await L.waitForTimeout(450);
      await fits(L, `${w}x${h} guided game`);
      await shot(L, `${w}-lesson`);
      const cut = await L.evaluate(() => {
        const st = document.querySelector('#status'), el = st.querySelector('.prompt');
        const texts = window.LP.lesson.STEPS.flatMap((x) => [x.text, x.picked, x.turned, x.discard]).filter(Boolean);
        return texts.filter((t) => { el.textContent = t; return el.getBoundingClientRect().bottom > st.getBoundingClientRect().bottom + 0.5; });
      });
      check(!cut.length, `${w}x${h}: guided game text cut off: ${cut.join(' | ')}`);
      await L.context().close();
    }

    // ---- online: five buttons, and the reactions open above them
    const A = await mk(568, 320, `http://localhost:${PORT}/`);
    await A.tap('[data-act="online"]');
    await A.fill('#net-name', 'Ann');
    await A.tap('[data-act="net-create"]');
    await A.tap('[data-act="net-addbot"]');
    await A.tap('[data-act="net-start"]');
    await A.waitForSelector('[data-act="react"]');
    await fits(A, 'online');
    // the very first view of a new game is shaped to the board, not zoomed out to a wide strip
    const shape = await A.$eval('#board', (el) => (el.viewBox.baseVal.width / el.viewBox.baseVal.height) / (el.clientWidth / el.clientHeight));
    check(shape < 1.3, 'the opening view is too wide for the board: ' + shape.toFixed(2));
    await A.tap('[data-act="react"]');
    await A.waitForTimeout(300);
    await fits(A, 'reactions open');
    check((await A.$$('.reactrow .btn')).length === 8, 'eight reactions');
    await shot(A, 'reactions');
    await A.tap('[data-react="0"]');
    await A.waitForSelector('.react');
    await A.waitForTimeout(400);
    check(await A.$eval('.react', (el) => el.getBoundingClientRect().left >= 0), 'the reaction shows on the screen');
    await shot(A, 'reacted');

    // ---- online: waiting for a quiet player, the nudge buttons can be reached
    const host = await mk(568, 320, `http://localhost:${PORT}/`);
    await host.tap('[data-act="online"]');
    await host.fill('#net-name', 'Bartholomew');
    await host.tap('[data-act="net-create"]');
    await host.waitForFunction(() => window.__leaky.net && window.__leaky.net.room && window.__leaky.net.code);
    const guest = await mk(568, 320, `http://localhost:${PORT}/?room=` + (await host.evaluate(() => window.__leaky.net.code)));
    await guest.fill('#net-name', 'Bartholomeus');
    await guest.tap('[data-act="net-join"]');
    await host.waitForFunction(() => window.__leaky.net.room.seats.length === 2);
    await host.tap('[data-act="net-start"]');
    await Promise.all([host, guest].map((p) => p.waitForFunction(() => window.__leaky.game && window.__leaky.net.turnAt)));
    const idler = await host.evaluate(() => window.__leaky.game.turn !== window.__leaky.viewer) ? host : guest;
    await idler.waitForTimeout(450);
    const still = JSON.stringify(await rects(idler));
    await idler.evaluate(() => { window.__leaky.net.turnAt = Date.now() - 70000; window.__leakyRender(); });
    await shot(idler, 'waiting');
    const btns = await idler.evaluate(() => {
      const st = document.querySelector('#status').getBoundingClientRect();
      return [...document.querySelectorAll('.waitrow .btn')].map((b) => { const r = b.getBoundingClientRect(); return r.height >= 40 && r.top >= st.top && r.bottom <= st.bottom + 0.5 && r.right <= innerWidth && b.scrollWidth <= b.clientWidth + 1 && b.scrollHeight <= b.clientHeight + 1; });
    });
    check(btns.length === 2 && btns.every(Boolean), 'the nudge and cover buttons fit: ' + btns);
    check(JSON.stringify(await rects(idler)) === still, 'the layout moved when the nudge buttons appeared');
  } catch (e) {
    errs.push(e.stack);
  } finally {
    await browser.close();
    srv.kill();
  }
  console.log(errs.length ? errs.join('\n') : 'ok: sideways phones');
  process.exit(errs.length ? 1 : 0);
})();
