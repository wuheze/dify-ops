/* 无头逻辑回归：不启浏览器，直接驱动核心逻辑
 * 1) 段位表断言  2) 挂机必死（天花板）  3) bot 自动寻缝下坠  4) 通关判定 */

import fs from 'node:fs';

const code = fs.readFileSync(new URL('../dist/game.js', import.meta.url), 'utf8');
(0, eval)(code);
const { Game, CFG, rankFor } = globalThis.__G100;

/* 1) 段位表 */
const expect = [
  [0, '青铜'], [9, '青铜'], [10, '白银'], [19, '白银'], [20, '黄金'], [34, '黄金'],
  [35, '铂金'], [49, '铂金'], [50, '钻石'], [64, '钻石'], [65, '星耀'], [79, '星耀'],
  [80, '王者'], [99, '王者'], [100, '传奇'],
];
for (const [f, n] of expect) {
  const r = rankFor(f);
  if (r.name !== n) throw new Error(`rankFor(${f}) = ${r.name}，期望 ${n}`);
}
console.log('✓ 段位表 15 项断言全过（青铜→白银→黄金→铂金→钻石→星耀→王者→传奇）');

/* 2) 挂机必死：不动就被天花板压死，判青铜 */
{
  let deaths = 0, floorAt = -1, rankName = '';
  const g = new Game({ onDeath: (f, r) => { deaths++; floorAt = f; rankName = r.name; } });
  g.reset(3);
  g.start();
  let frames = 0;
  while (g.phase === 'playing' && frames < 60 * 10) { g.update(1 / 60); frames++; }
  if (g.phase !== 'dead' || deaths !== 1) throw new Error('挂机未在 10 秒内死亡');
  if (floorAt !== 1 || rankName !== '青铜') throw new Error(`挂机死伤统计错误：${floorAt} 层 ${rankName}`);
  console.log(`✓ 挂机 ${(frames / 60).toFixed(2)}s 被天花板压死，结算：第 ${floorAt} 层 ${rankName}`);
}

/* 3) bot 自动寻缝：站着→找脚底这层的缝；下落中→找下一层的缝（就近优先） */
function gapsOnFloor(g, n) {
  const y = n * CFG.layerH;
  const plats = g.platforms
    .filter(q => !q.dead && Math.abs(q.y - y) < 4)
    .sort((a, b) => a.x - b.x);
  const opens = [];
  let cur = 0;
  for (const q of plats) {
    if (q.x > cur) opens.push([cur, q.x]);
    cur = Math.max(cur, q.x + q.w);
  }
  if (cur < CFG.W) opens.push([cur, CFG.W]);
  return opens.filter(([a, b]) => b - a >= CFG.playerW + 16);
}

function targetX(g, feet) {
  const boundary = Math.abs(feet / CFG.layerH - Math.round(feet / CFG.layerH)) < 0.02;
  const n = boundary ? Math.round(feet / CFG.layerH) : Math.floor(feet / CFG.layerH) + 1;
  const cx = g.player.x + g.player.w / 2;
  let best = null, bestDist = Infinity;
  for (const k of [n, n + 1, n + 2]) {
    for (const [a, b] of gapsOnFloor(g, k)) {
      const c = (a + b) / 2;
      if (Math.abs(c - cx) < bestDist) { bestDist = Math.abs(c - cx); best = c; }
    }
    if (best != null) break;
  }
  return best;
}

let bestFloor = 0, wins = 0, speedUps = 0;
for (let run = 1; run <= 12; run++) {
  const g = new Game({ onSpeedUp: () => speedUps++ });
  g.reset(run * 7919);
  g.start();
  let t = 0;
  while (g.phase === 'playing' && t < 300) {
    const feet = g.player.y + g.player.h;
    const target = targetX(g, feet);
    if (target == null) {
      g.input.left = false; g.input.right = false;
    } else {
      const cx = g.player.x + g.player.w / 2;
      g.input.left = cx > target + 10;   // 目标在左边 → 往左走
      g.input.right = cx < target - 10;  // 目标在右边 → 往右走
    }
    g.update(1 / 60);
    t += 1 / 60;
  }
  bestFloor = Math.max(bestFloor, g.displayFloor);
  if (g.phase === 'win') wins++;
  console.log(`  bot#${String(run).padStart(2)}：${String(g.displayFloor).padStart(3)} 层 ${g.phase === 'win' ? '🏆通关' : g.phase === 'dead' ? '💀阵亡' : '⏱超时'}，用时 ${t.toFixed(1)}s`);
}
if (bestFloor < 12) throw new Error(`bot 表现异常（最好只到 ${bestFloor} 层），寻缝/碰撞逻辑可能有 bug`);
if (speedUps === 0) throw new Error('提速事件从未触发');
console.log(`✓ bot 12 局最高 ${bestFloor} 层，提速事件触发 ${speedUps} 次`);

/* 4) 通关判定 */
{
  let wins2 = 0;
  const g = new Game({ onWin: () => wins2++ });
  g.reset(11);
  g.start();
  g.player.y = (CFG.winFloor - 1) * CFG.layerH - g.player.h;
  g.player.onGround = false;
  g.player.groundId = -1;
  g.update(1 / 60);
  if (g.phase !== 'win' || wins2 !== 1) throw new Error('第 100 层通关判定失败');
  console.log('✓ 到达第 100 层触发通关（传奇）');
}

console.log('\n全部通过。');
