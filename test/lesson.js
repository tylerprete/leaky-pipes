// The guided first game in the page: a newcomer is offered it, it plays through by tapping (phone)
// and by mouse drag (desktop), wrong moves are turned away, and it never touches a saved game.
// Also which table a player starts on.
const assert = require('assert');
const { chromium } = require('playwright');
const URL_ = 'file://' + require('path').resolve(__dirname, '../docs/index.html');
const PREFS = 'leaky-pipes-prefs';
const SAVE = 'leaky-pipes-v1';

const myTurn = (page) => page.waitForFunction(() => { const u = window.__leaky; return u.game && u.game.turn === 0 && !u.busy && u.game.phase !== 'over'; });
const step = (page) => page.evaluate(() => { const c = window.LP.lesson.current(window.__leaky.game); return { n: c.n, move: c.move }; });
const seq = (page) => page.evaluate(() => window.__leaky.game.seq);

async function open(browser, opts, storage) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(URL_);
  if (storage) {
    await page.evaluate((s) => { localStorage.clear(); for (const k in s) localStorage.setItem(k, JSON.stringify(s[k])); }, storage);
    await page.reload();
  }
  return page;
}

async function playLesson(page, drag) {
  for (let n = 1; n <= 7; n++) {
    await myTurn(page);
    const s = await step(page);
    assert.strictEqual(s.n, n);
    assert((await page.textContent('.coach .n')).includes(`Step ${n} of 7`));
    const m = s.move;
    const cell = `#board [data-i="${m.i}"]`;
    if (n === 1) {
      // something else first: another card can't be picked
      const before = await seq(page);
      await page.click('#hand .hcard:nth-child(2)');
      assert.strictEqual(await page.evaluate(() => window.__leaky.sel), null, 'only the glowing card can be picked');
      assert.strictEqual(await seq(page), before);
    }
    if (m.type === 'wrench') {
      await page.click('[data-act="wrench"]');
      await page.click(cell);
      await page.click('#hand .hcard:nth-child(3)');
      await page.click('[data-act="discard"]');
      continue;
    }
    if (n === 3) {
      await page.click('[data-act="wrench"]');
      assert.strictEqual(await page.evaluate(() => window.__leaky.wrench), false, 'the first leak is fixed with a card');
    }
    const card = `[data-card="${m.cardId}"]`;
    if (drag && !m.flip && n !== 4) {
      const a = await page.locator(card).boundingBox();
      const b = await page.locator(cell).boundingBox();
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
      await page.mouse.up();
    } else {
      await page.click(card);
      if (n === 1) {
        const before = await seq(page);
        await page.click('[data-act="discard"]');
        assert.strictEqual(await seq(page), before, 'the card for this step cannot be thrown away');
      }
      if (n === 2) {
        assert(/wrong way up/.test(await page.textContent('.coach')));
        await page.click(card);
        assert(/That fits/.test(await page.textContent('.coach')), 'turning the card changes the words');
      }
      await page.waitForTimeout(400); // the table zooms to fit
      await page.click(cell);
    }
  }
  await page.waitForSelector('[data-act="lesson-next"]');
  assert.strictEqual(await page.evaluate(() => window.__leaky.game.winner), 0);
}

(async () => {
  const browser = await chromium.launch();
  const phone = { viewport: { width: 390, height: 844 }, hasTouch: true };
  await Promise.all([
    (async () => {
      const page = await open(browser, phone);
      assert(await page.isVisible('.firsttime [data-act="lesson"]'), 'a newcomer is offered the guided game');
      assert.strictEqual(await page.evaluate(() => window.__leaky.table), 'endless');
      await page.click('[data-act="lesson"]');
      await playLesson(page, false);
      await page.click('[data-act="lesson-next"]');
      const g = await page.evaluate(() => { const g = window.__leaky.game; return { lesson: !!g.lesson, level: g.level, table: g.table, need: g.required }; });
      assert.deepStrictEqual(g, { lesson: false, level: 'easy', table: 'endless', need: 12 });
      await page.reload();
      assert(!(await page.$('.firsttime')), 'not offered again');
      assert(await page.$('[data-act="resume"]'), 'the real game was saved');
      assert.deepStrictEqual(page.errors, []);
      console.log('ok  phone: offered, played by tapping, then a real Easy game');
    })(),
    (async () => {
      // someone with a game in progress plays it from How to play, by dragging, then resumes
      const page = await open(browser, { viewport: { width: 1280, height: 800 } }, { [PREFS]: { sound: false, level: 'hard', table: 'shared', deck: 'tuned' } });
      assert(!(await page.$('.firsttime')), 'someone who has played is not offered it up front');
      await page.click('[data-act="start"]');
      const saved = await page.evaluate((k) => localStorage.getItem(k), SAVE);
      await page.click('#menuBtn');
      await page.click('[data-act="rules"]');
      await page.click('[data-act="lesson"]');
      await playLesson(page, true);
      assert.strictEqual(await page.evaluate((k) => localStorage.getItem(k), SAVE), saved, 'the saved game is untouched');
      await page.click('[data-act="setup"]');
      await page.click('[data-act="resume"]');
      assert.strictEqual(await page.evaluate(() => window.__leaky.game.table), 'shared');
      assert.deepStrictEqual(page.errors, []);
      console.log('ok  desktop: opened from How to play, played by dragging, saved game kept');
    })(),
    (async () => {
      const page = await open(browser, phone);
      await page.click('[data-act="lesson"]');
      await page.click('#menuBtn');
      await page.click('[data-act="close"]'); // back to the lesson
      await myTurn(page);
      assert(await page.$('.hcard.hinted'), 'still marked after the menu');
      await page.click('#menuBtn');
      await page.click('[data-act="setup"]');
      assert(await page.$('[data-act="start"]'));
      assert(!(await page.$('[data-act="resume"], [data-act="close"], .firsttime')), 'skipped: nothing to go back to');
      assert.deepStrictEqual(page.errors, []);
      console.log('ok  skipping it goes to the setup screen');
    })(),
    (async () => {
      const table = async (prefs) => {
        const page = await open(browser, phone, { [PREFS]: prefs });
        const t = await page.evaluate(() => window.__leaky.table);
        return [t, page];
      };
      const [old, page] = await table({ sound: true, level: 'normal', table: 'classic', deck: 'tuned' });
      assert.strictEqual(old, 'endless', 'an old saved Classic was only the old default');
      await page.click('[data-table="classic"]');
      await page.reload();
      assert.strictEqual(await page.evaluate(() => window.__leaky.table), 'classic', 'picking Classic sticks');
      assert.strictEqual((await table({ table: 'shared' }))[0], 'shared', 'an old saved Shared was picked');
      console.log('ok  default table: Endless, unless another was picked');
    })(),
  ]);
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
