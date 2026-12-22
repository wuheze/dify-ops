"use strict";
/* ============================================================
 * 《下一百层》 核心逻辑（纯 TypeScript，无任何 DOM 依赖）
 * 后续整体拷贝进像塑 Game2D 脚本，替换 browser.ts 适配层即可。
 *
 * 坐标系：y 向下为正。世界不动，死亡天花板以 speed 下压（等价镜头上滚）。
 * 相机只下不上：目标 = max(天花板-110, 玩家-0.82H)，指数平滑下移；
 * 玩家甩开天花板超过 0.68 屏时天花板橡皮筋加速追赶，地图永不停住。
 * ============================================================ */
/* 段位表：死亡/通关时按到达层数结算，附带嘲讽 */
const RANKS = [
    { min: 0, name: '青铜', title: '守门员', quip: '塔顶风景还行吧？要不坐着再看会儿？', color: '#b08d57' },
    { min: 10, name: '白银', title: '电梯乘客', quip: '别人下楼靠腿，你下楼靠运气。', color: '#c8ccd4' },
    { min: 20, name: '黄金', title: '楼梯健将', quip: '有点东西，但也就一点点。', color: '#e6c35c' },
    { min: 35, name: '铂金', title: '下滑选手', quip: '楼下的空气还好吗？带个口罩吧。', color: '#7fd4c1' },
    { min: 50, name: '钻石', title: '坠落大师', quip: '地心引力见你都要敬三分。', color: '#7fb4ff' },
    { min: 65, name: '星耀', title: '穿楼专家', quip: '地板：他太快了，真的拦不住。', color: '#c98bff' },
    { min: 80, name: '王者', title: '全楼最靓', quip: '就差临门一脚，可惜了，真的可惜。', color: '#ff9a62' },
    { min: 100, name: '传奇', title: '真·百层狠人', quip: '这塔已经困不住你了，慢走不送。', color: '#ffd700' },
];
function rankFor(floor) {
    let r = RANKS[0];
    for (const d of RANKS)
        if (floor >= d.min)
            r = d;
    return r;
}
/* 数值表：全部集中在这，像塑端按同表调参 */
const CFG = {
    W: 720, H: 1280, // 设计分辨率（像塑同款）
    playerW: 56, playerH: 64,
    gravity: 2400, maxFall: 1200,
    accel: 5200, friction: 0.82, // 摩擦按 1/60s 步长
    maxVx: 620,
    layerH: 112, platH: 26,
    ceilingStartLayers: 3, // 出生头顶预留几层的安全距离
    /* 提速：每 10 层 +1 档，速度 = min(speedMax, base + 档位*per) */
    speedBase: 112, speedPerTier: 18, speedMax: 244, speedTierEvery: 10,
    gapMax: 178, gapMin: 92, gapNarrowPerFloor: 0.85,
    moveFrom: 3, crumbleFrom: 5, spikeFrom: 10,
    movePMax: 0.28, crumblePMax: 0.34, spikePMax: 0.24,
    spikeStackDist: 180, // 连续两层地刺中心轴最小间距（防刺墙）
    crumbleDelay: 0.32,
    winFloor: 100,
    /* 相机与天花板：平滑下移、只下不上；玩家甩太远时天花板橡皮筋追赶（地图永不停） */
    camSmooth: 10,
    rubberScreens: 0.68, // 天花板允许落后的最大屏数
    rubberRate: 3.2, // 超出部分按此速率追
};
/* 可复现的种子随机（mulberry32），方便回归测试 */
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
class Game {
    constructor(cb = {}) {
        this.input = { left: false, right: false };
        this.phase = 'ready';
        this.player = {
            x: 0, y: 0, w: 0, h: 0,
            vx: 0, vy: 0,
            onGround: false, groundId: -1, face: 1,
        };
        this.platforms = [];
        this.ceilingY = 0; // 死亡线（世界 y）
        this.camTop = 0;
        this.floor = 0; // 已到达最深 floorIndex（0 起，显示值 = +1）
        this.time = 0;
        this.speed = CFG.speedBase;
        this.deathCause = ''; // 结算界面展示死因
        this.rand = mulberry32(1);
        this.nextId = 1;
        this.genFloorIdx = 0; // 已生成到的层
        this.lastTier = -1;
        this.cb = cb;
        this.reset(1);
    }
    get displayFloor() {
        return Math.min(this.floor + 1, CFG.winFloor);
    }
    reset(seed) {
        this.rand = mulberry32(seed >>> 0 || 1);
        this.phase = 'ready';
        this.platforms = [];
        this.floor = 0;
        this.time = 0;
        this.speed = CFG.speedBase;
        this.nextId = 1;
        this.lastTier = -1;
        const p = this.player;
        p.w = CFG.playerW;
        p.h = CFG.playerH;
        p.x = (CFG.W - p.w) / 2;
        p.y = -p.h; // 站在 y=0 的出生整层上
        p.vx = 0;
        p.vy = 0;
        p.onGround = true;
        p.groundId = -1;
        p.face = 1;
        this.input.left = false;
        this.input.right = false;
        this.ceilingY = -CFG.layerH * CFG.ceilingStartLayers;
        this.genFloorIdx = -1;
        this.camTop = this.ceilingY - 110;
        this.generateAhead(); // 生成第 0 层（含出生缺口）及下方若干层
        // 把玩家放到第 0 层最靠近中央的平台段上
        const floor0 = this.platforms.filter(q => Math.abs(q.y) < 1);
        let stand = floor0[0];
        for (const q of floor0) {
            if (Math.abs(q.x + q.w / 2 - CFG.W / 2) < Math.abs(stand.x + stand.w / 2 - CFG.W / 2))
                stand = q;
        }
        p.x = clamp(stand.x + stand.w / 2 - p.w / 2, 6, CFG.W - p.w - 6);
        p.y = stand.y - p.h;
        p.onGround = true;
        p.groundId = stand.id;
    }
    start() {
        if (this.phase === 'ready')
            this.phase = 'playing';
    }
    update(dt) {
        if (this.phase !== 'playing')
            return;
        dt = Math.min(dt, 0.033);
        this.time += dt;
        this.stepPlayer(dt);
        if (this.phase !== 'playing')
            return;
        this.stepPlatforms(dt);
        this.stepWorld(dt);
    }
    /* ---------- 玩家：附着/脱离 → 水平 → 垂直(扫掠式单向碰撞) ---------- */
    stepPlayer(dt) {
        const p = this.player;
        // 1) 地面附着检查（平台消失/移开/碎裂 → 脱离）
        if (p.onGround) {
            const g = this.findPlat(p.groundId);
            const overlap = g && !g.dead && p.x + p.w > g.x + 2 && p.x < g.x + g.w - 2;
            if (!overlap) {
                p.onGround = false;
                p.groundId = -1;
                p.vy = 0;
            }
            else {
                p.y = g.y - p.h;
                if (g.type === 'move')
                    p.x += g.vx * dt; // 移动平台带人走
                if (g.type === 'crumble' && g.crumbleT < 0)
                    g.crumbleT = CFG.crumbleDelay;
            }
        }
        // 2) 水平：加速度 + 摩擦 + 限速 + 撞墙
        const dir = (this.input.right ? 1 : 0) - (this.input.left ? 1 : 0);
        if (dir !== 0) {
            p.vx += dir * CFG.accel * dt;
            p.face = dir;
        }
        else {
            p.vx *= Math.pow(CFG.friction, dt * 60);
        }
        p.vx = clamp(p.vx, -CFG.maxVx, CFG.maxVx);
        p.x += p.vx * dt;
        if (p.x < 6) {
            p.x = 6;
            p.vx = Math.max(0, p.vx);
        }
        if (p.x > CFG.W - p.w - 6) {
            p.x = CFG.W - p.w - 6;
            p.vx = Math.min(0, p.vx);
        }
        // 3) 垂直：下落 + 单向平台碰撞（扫掠判定，防穿透）
        if (!p.onGround) {
            const feetPrev = p.y + p.h;
            p.vy = Math.min(p.vy + CFG.gravity * dt, CFG.maxFall);
            p.y += p.vy * dt;
            const feet = p.y + p.h;
            let landed = null;
            for (const q of this.platforms) {
                if (q.dead)
                    continue;
                if (feetPrev <= q.y && feet >= q.y &&
                    p.x + p.w > q.x + 2 && p.x < q.x + q.w - 2) {
                    if (q.type === 'spike') {
                        this.die('spike');
                        return;
                    } // 踩刺即死
                    if (!landed || q.y < landed.y)
                        landed = q; // 取最高的一块
                }
            }
            if (landed) {
                p.y = landed.y - p.h;
                p.vy = 0;
                p.onGround = true;
                p.groundId = landed.id;
                if (landed.type === 'crumble' && landed.crumbleT < 0)
                    landed.crumbleT = CFG.crumbleDelay;
                this.cb.onLand?.(this.displayFloor, landed.type);
            }
        }
    }
    /* ---------- 平台：移动振荡 + 碎裂倒计时 ---------- */
    stepPlatforms(dt) {
        for (const q of this.platforms) {
            if (q.dead)
                continue;
            if (q.type === 'move') {
                q.x += q.vx * dt;
                if (q.x <= q.minX) {
                    q.x = q.minX;
                    q.vx = Math.abs(q.vx);
                }
                if (q.x >= q.maxX) {
                    q.x = q.maxX;
                    q.vx = -Math.abs(q.vx);
                }
            }
            if (q.type === 'crumble' && q.crumbleT >= 0) {
                q.crumbleT -= dt;
                if (q.crumbleT <= 0) {
                    q.dead = true;
                    this.cb.onCrumble?.(q.x + q.w / 2, q.y); // 塌掉瞬间（平台中心）
                }
            }
        }
    }
    /* ---------- 世界：提速 → 天花板 → 死亡 → 层数 → 相机 → 生成/回收 ---------- */
    stepWorld(dt) {
        const tier = Math.floor(this.displayFloor / CFG.speedTierEvery);
        if (tier !== this.lastTier) {
            const prev = this.speed;
            this.lastTier = tier;
            this.speed = Math.min(CFG.speedMax, CFG.speedBase + tier * CFG.speedPerTier);
            if (tier > 0 && this.speed > prev)
                this.cb.onSpeedUp?.(this.displayFloor, this.speed);
        }
        /* 天花板下压 + 橡皮筋追赶：玩家甩开太远时加速追上，
         * 保证死亡压力始终在场、地图永不停住 */
        this.ceilingY += this.speed * dt;
        const lag = this.player.y - this.ceilingY;
        const maxLag = CFG.H * CFG.rubberScreens;
        if (lag > maxLag) {
            this.ceilingY += (lag - maxLag) * Math.min(1, CFG.rubberRate * dt);
        }
        if (this.player.y <= this.ceilingY + 2) {
            this.die('ceiling');
            return;
        }
        const fi = Math.floor((this.player.y + this.player.h) / CFG.layerH);
        if (fi > this.floor)
            this.floor = fi;
        if (this.floor + 1 >= CFG.winFloor) {
            this.phase = 'win';
            this.cb.onWin?.(this.displayFloor, rankFor(this.displayFloor));
            return;
        }
        /* 相机：目标取 max(天花板锚点, 玩家锚点)，指数平滑下移且只下不上 */
        const target = Math.max(this.ceilingY - 110, this.player.y - CFG.H * 0.82);
        const smooth = this.camTop + (target - this.camTop) * Math.min(1, CFG.camSmooth * dt);
        this.camTop = Math.max(this.camTop, smooth);
        this.generateAhead();
        this.platforms = this.platforms.filter(q => !q.dead && q.y + q.h > this.camTop - 320);
    }
    die(cause) {
        if (this.phase !== 'playing')
            return;
        this.phase = 'dead';
        this.deathCause = cause;
        const d = this.displayFloor;
        this.cb.onDeath?.(d, rankFor(d));
    }
    findPlat(id) {
        for (const q of this.platforms)
            if (q.id === id)
                return q;
        return null;
    }
    /* ---------- 关卡生成：按层随机留缝，难度随层数插值 ---------- */
    generateAhead() {
        while ((this.genFloorIdx + 1) * CFG.layerH < this.camTop + CFG.H * 2) {
            this.genFloorIdx++;
            this.spawnFloor(this.genFloorIdx);
        }
    }
    spawnFloor(n) {
        const r = this.rand;
        const pMove = n >= CFG.moveFrom ? Math.min(CFG.movePMax, 0.06 + (n - CFG.moveFrom) * 0.006) : 0;
        const pCrumble = n >= CFG.crumbleFrom ? Math.min(CFG.crumblePMax, 0.08 + (n - CFG.crumbleFrom) * 0.006) : 0;
        const pSpike = n >= CFG.spikeFrom ? Math.min(CFG.spikePMax, 0.04 + (n - CFG.spikeFrom) * 0.006) : 0;
        /* ---- 层型抽取：普通 / 易碎层 / 整层移动 / 刺守层 / 宽缝喘息层 ---- */
        let kind = 'normal';
        const kRoll = r();
        if (n >= 15 && n < CFG.winFloor - 3 && kRoll < 0.06)
            kind = 'fragile';
        else if (n >= 10 && kRoll < 0.12)
            kind = 'moving';
        else if (n >= 12 && kRoll < 0.17)
            kind = 'guarded';
        else if (n >= 3 && kRoll < 0.34)
            kind = 'relief';
        /* ---- 缝隙数量：随层数 1~3 随机（前期起就以双缝为主） ---- */
        let gapCount = 1;
        const gc = r();
        if (n < 10)
            gapCount = gc < 0.6 ? 2 : 1;
        else if (n < 40)
            gapCount = gc < 0.2 ? 1 : gc < 0.75 ? 2 : 3;
        else
            gapCount = gc < 0.1 ? 1 : gc < 0.6 ? 2 : 3;
        if (kind === 'moving')
            gapCount = Math.max(gapCount, 2); // 移动层至少两个出口
        /* ---- 预抽单块移动平台（单缝时放宽缝宽保公平） ---- */
        const wantMover = kind === 'normal' && n >= CFG.moveFrom && r() < pMove;
        /* ---- 缝宽：基础值 × 每缝随机浮动 ---- */
        const baseGap = Math.max(CFG.gapMin, CFG.gapMax - n * CFG.gapNarrowPerFloor);
        const scale = kind === 'relief' ? 1.5 : 0.8 + r() * 0.45;
        const boost = wantMover && gapCount === 1 ? 1.3 : 1;
        /* ---- 按槽位布置缝隙：缝在槽内两侧各留 minSeg/2+2，保证缝间与两端平台段
         *    严格 > minSeg（多留 4px 对冲浮点误差，避免 72.0 被算成 71.999…） ---- */
        const minSeg = 72;
        const slack = 4;
        const gaps = [];
        const span = CFG.W - 20 - 2 * minSeg; // 两侧留边后的可用跨度
        const slotW = span / gapCount;
        for (let i = 0; i < gapCount; i++) {
            const gw = Math.max(CFG.gapMin, Math.min(baseGap * scale * boost, slotW - minSeg - slack));
            const lo = 10 + minSeg + i * slotW;
            gaps.push({
                x: lo + minSeg / 2 + slack / 2 + r() * Math.max(0, slotW - minSeg - slack - gw),
                w: gw,
            });
        }
        if (gaps.length === 0)
            gaps.push({ x: 60 + r() * (CFG.W - 120 - baseGap), w: baseGap });
        gaps.sort((a, b) => a.x - b.x);
        /* ---- 缝隙切出的平台段（恰等于 minSeg 的段也要保留） ---- */
        const segs = [];
        let cur = 10;
        for (const g of gaps) {
            if (g.x - cur >= minSeg)
                segs.push({ x: cur, w: g.x - cur });
            cur = g.x + g.w;
        }
        if (CFG.W - 10 - cur >= minSeg)
            segs.push({ x: cur, w: CFG.W - 10 - cur });
        if (segs.length === 0)
            return;
        /* ---- 连续层地刺错位规则：与上一层地刺中心轴太近的段不放刺 ---- */
        const prevSpikes = n > 0
            ? this.platforms.filter(q => Math.abs(q.y - (n - 1) * CFG.layerH) < 1 && q.type === 'spike')
            : [];
        const spikeOK = (i) => {
            const cx = segs[i].x + segs[i].w / 2;
            return prevSpikes.every(q => Math.abs(q.x + q.w / 2 - cx) >= CFG.spikeStackDist);
        };
        /* ---- 类型分配（每层移动平台 0~2 块上限） ---- */
        const types = segs.map(() => 'normal');
        let movers = 0;
        if (kind === 'fragile') {
            for (let i = 0; i < types.length; i++)
                types[i] = 'crumble'; // 整层易碎：落脚即塌
        }
        else if (kind === 'moving') {
            // 横移层：随机挑至多 2 块移动，其余普通
            const order = segs.map((_, i) => i);
            for (let i = order.length - 1; i > 0; i--) {
                const j = Math.floor(r() * (i + 1));
                [order[i], order[j]] = [order[j], order[i]];
            }
            for (const i of order.slice(0, 2))
                types[i] = 'move';
            movers = Math.min(2, segs.length);
        }
        else {
            if (wantMover) {
                types[Math.floor(r() * segs.length)] = 'move';
                movers++;
            }
            for (let i = 0; i < segs.length; i++) {
                if (types[i] !== 'normal')
                    continue;
                const roll = r();
                if (roll < pSpike && spikeOK(i))
                    types[i] = 'spike';
                else if (roll < pSpike + pCrumble)
                    types[i] = 'crumble';
                else if (movers < 2 && roll < pSpike + pCrumble + pMove) {
                    types[i] = 'move';
                    movers++;
                }
            }
            if (kind === 'guarded') { // 刺守层：最宽且不与上层地刺对轴的段变刺
                const order = segs.map((_, i) => i).sort((a, b) => segs[b].w - segs[a].w);
                for (const i of order) {
                    if (spikeOK(i)) {
                        types[i] = 'spike';
                        break;
                    }
                }
            }
        }
        /* ---- 公平保底：不能整层无落脚点 ---- */
        if (!types.some(t => t !== 'spike')) {
            let widest = 0;
            for (let i = 1; i < segs.length; i++)
                if (segs[i].w > segs[widest].w)
                    widest = i;
            types[widest] = 'normal';
        }
        const y = n * CFG.layerH;
        for (let i = 0; i < segs.length; i++) {
            this.spawnPlat(segs[i].x, y, segs[i].w, types[i], n);
        }
    }
    spawnPlat(x, y, w, type, floorIdx = 0) {
        const plat = {
            id: this.nextId++, x, y, w, h: CFG.platH,
            type, vx: 0, minX: x, maxX: x, crumbleT: -1, dead: false,
        };
        if (type === 'move') {
            const amp = 85;
            // 速度随机化：同层有快有慢——15% 概率偏快（1.5~2.0 倍），其余 0.4~1.5 倍
            let v = 36 + floorIdx * 0.6;
            if (this.rand() < 0.15)
                v *= 1.5 + this.rand() * 0.5;
            else
                v *= 0.4 + this.rand() * 1.1;
            plat.vx = (this.rand() < 0.5 ? -1 : 1) * Math.min(190, v);
            plat.minX = Math.max(10, x - amp);
            plat.maxX = Math.min(CFG.W - 10 - w, x + amp);
            if (plat.maxX < plat.minX) {
                plat.minX = x;
                plat.maxX = x;
                plat.vx = 0;
            }
        }
        this.platforms.push(plat);
    }
}
/* 浏览器与测试通过全局变量取用（像塑版直接把本文件内容并入脚本） */
globalThis.__G100 = { Game, CFG, RANKS, rankFor };
