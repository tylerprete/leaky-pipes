// How strong and how rough each computer level is: one seat plays the level, the rest play the
// other one. Reports the win rate, leaks sprung per game by that seat, and the game length.
// Usage: node tools/levels.js [level] [others] [games] [table]
//   node tools/levels.js easy normal 2000 endless
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const LP = require('../src/engine.js');
const B = require('../src/bot.js');

if (!isMainThread) {
  const { level, others, table, jobs } = workerData;
  const a = B.forLevel(level);
  const b = B.forLevel(others);
  parentPort.postMessage(
    jobs.map(([n, k]) => {
      const seat = k % n;
      const g = LP.newGame({ players: Array.from({ length: n }, (_, i) => ({ name: 'P' + i, kind: 'bot' })), seed: 5000 + Math.floor(k / n) * 7, table, deck: 'tuned' });
      let leaks = 0;
      while (g.phase !== 'over') {
        const p = g.turn;
        const m = (p === seat ? a : b).chooseMove(g, p);
        if (p === seat && m.target != null && m.target !== p) leaks++;
        const r = LP.applyMove(g, p, m);
        if (!r.ok) throw new Error(r.reason);
      }
      return { n, won: g.winner === seat, leaks, rounds: g.turns / n };
    })
  );
} else {
  const [level = 'easy', others = 'normal', games = '2000', table = 'endless'] = process.argv.slice(2);
  const jobs = [2, 3, 4].flatMap((n) => Array.from({ length: +games }, (_, k) => [n, k]));
  const W = Math.min(4, require('os').cpus().length);
  Promise.all(
    Array.from({ length: W }, (_, i) =>
      new Promise((res, rej) => {
        const w = new Worker(__filename, { workerData: { level, others, table, jobs: jobs.filter((_, j) => j % W === i) } });
        w.on('message', res);
        w.on('error', rej);
      })
    )
  ).then((parts) => {
    const all = parts.flat();
    console.log(`${level} against ${others}, ${table} table, tuned deck, ${games} games each`);
    for (const n of [2, 3, 4]) {
      const x = all.filter((r) => r.n === n);
      const avg = (f) => x.reduce((s, r) => s + f(r), 0) / x.length;
      const q = avg((r) => (r.won ? 1 : 0));
      console.log(`  ${n} players: wins ${(100 * q).toFixed(1)}% ±${(196 * Math.sqrt((q * (1 - q)) / x.length)).toFixed(1)} (even: ${(100 / n).toFixed(0)}%), ${avg((r) => r.leaks).toFixed(2)} leaks sprung per game, ${avg((r) => r.rounds).toFixed(1)} rounds`);
    }
  });
}
