/* 无头逻辑回归：不启浏览器，直接驱动核心逻辑
 * 1) 段位表  2) 挂机饿死  3) bot 自动吃豆（追食物目标点）  4) 金豆出现过 */

import fs from 'node:fs';

const code = fs.readFileSync(new URL('../dist/game.js', import.meta.url), 'utf8');
(0, eval)(code);
const { SnakeGame, CFG, rankFor } = globalThis.__SNAKE;

/* 1) 段位表 */
const expect = [
  [0, '青铜'], [4, '青铜'], [5, '白银'], [11, '白银'], [12, '黄金'], [19, '黄金'],
  [20, '铂金'], [29, '铂金'], [30, '钻石'], [44, '钻石'], [45, '星耀'], [59, '星耀'],
  [60, '王者'], [79, '王者'], [80, '传奇'], [120, '传奇'],
];
for (const [s, n] of expect) {
  const r = rankFor(s);
  if (r.name !== n) throw new Error(`rankFor(${s}) = ${r.name}，期望 ${n}`);
}
console.log('✓ 段位表 16 项断言全过（青铜→白银→黄金→铂金→钻石→星耀→王者→传奇）');

/* 2) 挂机必死：头不动 → 饿到烧尾 → 烧尽死亡 */
{
  let deaths = 0, scoreAt = -1, rankName = '', cause = '';
  const g = new SnakeGame({ onDeath: (s, r, c) => { deaths++; scoreAt = s; rankName = r.name; cause = c; } });
  g.reset(3);
  g.start();
  let frames = 0;
  while (g.phase === 'playing' && frames < 60 * 60) { g.update(1 / 60); frames++; }
  if (g.phase !== 'dead' || deaths !== 1) throw new Error('挂机未在 60 秒内死亡');
  if (scoreAt !== 0 || rankName !== '青铜' || cause !== 'burned') {
    throw new Error(`挂机统计错误：${scoreAt} 分 ${rankName} ${cause}`);
  }
  console.log(`✓ 挂机 ${(frames / 60).toFixed(1)}s 饿到烧尽死亡，结算：${scoreAt} 分 ${rankName}（${cause}）`);
}

/* 3) bot：目标点直奔食物 */
let bestScore = 0, sumScore = 0, goldenSeen = 0;
const causes = {};
for (let run = 1; run <= 12; run++) {
  const g = new SnakeGame({
    onSpawn: (f) => { if (f.type === 'golden') goldenSeen++; },
    onDeath: (s, r, c) => { causes[c] = (causes[c] || 0) + 1; },
  });
  g.reset(run * 7919);
  g.start();
  let t = 0;
  while (g.phase === 'playing' && t < 300) {
    if (g.food) g.setHeadTarget(g.food.x, g.food.y);
    g.update(1 / 60);
    t += 1 / 60;
  }
  bestScore = Math.max(bestScore, g.score);
  sumScore += g.score;
  const c = g.deathCause || 'timeout';
  console.log(`  bot#${String(run).padStart(2)}：${String(g.score).padStart(3)} 分 · 身长 ${g.nodes.length + 1} 节 · ${c === 'bite' ? '咬到自己' : c === 'burned' ? '烧尽' : '存活'} · ${t.toFixed(1)}s`);
}
if (bestScore < 10) throw new Error(`bot 表现异常（最好 ${bestScore} 分），追踪/吃豆逻辑可能有 bug`);
console.log(`✓ bot 12 局：最高 ${bestScore} 分，平均 ${(sumScore / 12).toFixed(1)} 分，死因 ${JSON.stringify(causes)}`);
if (goldenSeen === 0) throw new Error('金豆从未出现');
console.log(`✓ 金豆出现过 ${goldenSeen} 次`);

console.log('\n全部通过。');
