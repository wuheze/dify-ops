"use strict";
/* 《鼻尖贪吃蛇》浏览器适配层：canvas 渲染 + 鼠标/触屏输入 + 音效
 * (像塑版：鼠标/手指 → 鼻尖坐标；canvas 蛇身 → Game2D 精灵链)
 * 渲染要点：蛇身沿轨迹密集采样成连续渐变体（不是珠子串）；
 * 顶部 0~158 为 HUD 面板保留区，蛇头与食物只在面板下方活动。 */
(function () {
    const { SnakeGame, CFG, RANKS, rankFor } = globalThis.__SNAKE;
    const canvas = document.getElementById('game');
    const ctx = canvas.getContext('2d');
    const FONT = '"Segoe UI", "Microsoft YaHei", sans-serif';
    const W = CFG.W, H = CFG.H;
    const HEAD_R = 24;
    const PANEL_H = 158;
    /* ============ 背景缓存：深绿有机圆点瓦片 ============ */
    const bgTile = document.createElement('canvas');
    bgTile.width = W;
    bgTile.height = 160;
    {
        const b = bgTile.getContext('2d');
        b.fillStyle = '#0e1c16';
        b.fillRect(0, 0, W, 160);
        for (let row = 0; row < 4; row++) {
            for (let col = 0; col < 8; col++) {
                const x = col * 90 + (row % 2 ? 45 : 0) + 20;
                const y = row * 40 + 20;
                b.fillStyle = 'rgba(44,86,66,0.13)';
                b.beginPath();
                b.arc(x, y, 26, 0, Math.PI * 2);
                b.fill();
                b.fillStyle = 'rgba(255,255,255,0.02)';
                b.beginPath();
                b.arc(x - 6, y - 6, 8, 0, Math.PI * 2);
                b.fill();
            }
        }
    }
    const bgPattern = ctx.createPattern(bgTile, 'repeat');
    const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
    bgGrad.addColorStop(0, 'rgba(8,16,12,0.35)');
    bgGrad.addColorStop(0.5, 'rgba(8,16,12,0)');
    bgGrad.addColorStop(1, 'rgba(5,10,8,0.5)');
    /* ============ 状态 ============ */
    let best = Number(localStorage.getItem('snake.best') || 0);
    let endAt = 0;
    let shake = 0, shakeT = 0;
    let readySince = performance.now();
    let eatPops = [];
    /* ============ 音效 ============ */
    let ac = null;
    function ensureAudio() {
        if (ac)
            return;
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (Ctor)
            ac = new Ctor();
    }
    function beep(f0, f1, dur, type, vol = 0.12, delay = 0) {
        if (!ac)
            return;
        if (ac.state === 'suspended')
            void ac.resume();
        const t0 = ac.currentTime + delay;
        const o = ac.createOscillator();
        const g = ac.createGain();
        o.type = type;
        o.frequency.setValueAtTime(f0, t0);
        o.frequency.exponentialRampToValueAtTime(Math.max(30, f1), t0 + dur);
        g.gain.setValueAtTime(vol, t0);
        g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
        o.connect(g).connect(ac.destination);
        o.start(t0);
        o.stop(t0 + dur + 0.02);
    }
    let noiseBuf = null;
    function getNoise() {
        if (!noiseBuf) {
            noiseBuf = ac.createBuffer(1, Math.floor(ac.sampleRate * 0.2), ac.sampleRate);
            const d = noiseBuf.getChannelData(0);
            for (let i = 0; i < d.length; i++)
                d[i] = Math.random() * 2 - 1;
        }
        return noiseBuf;
    }
    function crack(vol = 0.3) {
        if (!ac)
            return;
        if (ac.state === 'suspended')
            void ac.resume();
        const src = ac.createBufferSource();
        src.buffer = getNoise();
        src.playbackRate.value = 0.9 + Math.random() * 0.3;
        const f = ac.createBiquadFilter();
        f.type = 'bandpass';
        f.frequency.value = 1800;
        f.Q.value = 1.2;
        const g = ac.createGain();
        g.gain.setValueAtTime(vol, ac.currentTime);
        g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.12);
        src.connect(f).connect(g).connect(ac.destination);
        src.start();
        src.stop(ac.currentTime + 0.14);
    }
    const parts = [];
    const MAX_P = 200;
    function spawnParts(x, y, n, colors, spd, grav, size = 4) {
        for (let i = 0; i < n && parts.length < MAX_P; i++) {
            const a = Math.random() * Math.PI * 2;
            const s = spd * (0.4 + Math.random() * 0.6);
            parts.push({
                x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s - spd * 0.2,
                life: 0, max: 0.45 + Math.random() * 0.4,
                size: size * (0.6 + Math.random() * 0.8),
                color: colors[(Math.random() * colors.length) | 0], grav,
            });
        }
    }
    function stepParts(dt) {
        for (let i = parts.length - 1; i >= 0; i--) {
            const p = parts[i];
            p.life += dt;
            if (p.life >= p.max) {
                parts.splice(i, 1);
                continue;
            }
            p.vy += p.grav * dt;
            p.x += p.vx * dt;
            p.y += p.vy * dt;
        }
    }
    const dust = [];
    for (let i = 0; i < 22; i++) {
        dust.push({ x: Math.random() * W, y: Math.random() * H, s: 1.5 + Math.random() * 2.5, v: 10 + Math.random() * 20 });
    }
    /* ============ 游戏实例 ============ */
    const game = new SnakeGame({
        onEat: (score, type, x, y) => {
            const golden = type === 'golden';
            beep(golden ? 620 : 420, golden ? 990 : 700, 0.09, 'square', 0.1);
            if (golden)
                beep(880, 1320, 0.1, 'square', 0.1, 0.08);
            eatPops.push({ x, y, text: golden ? '+3' : '+1', t: performance.now() });
            spawnParts(x, y, golden ? 16 : 10, golden ? ['#ffd700', '#fff3b0', '#ff9a62'] : ['#ff5d5d', '#ffb26b', '#fff'], 170, 260, golden ? 4.5 : 3.5);
            shake = Math.min(shake + (golden ? 4 : 2.5), 5);
            shakeT = performance.now();
        },
        onHungry: () => {
            beep(220, 110, 0.4, 'sawtooth', 0.16);
        },
        onBurn: (x, y) => {
            crack(0.32);
            beep(120, 60, 0.15, 'square', 0.1);
            spawnParts(x, y, 10, ['#ff8a3d', '#ffce63', '#e05252'], 130, -160, 4);
        },
        onDeath: (score) => {
            endAt = performance.now();
            best = Math.max(best, score);
            localStorage.setItem('snake.best', String(best));
            beep(240, 45, 0.55, 'sawtooth', 0.2);
            shake = 15;
            shakeT = performance.now();
            for (const n of game.nodes) {
                spawnParts(n.x, n.y, 3, ['#5cbf6a', '#3f8a4c', '#2c5e36'], 150, 420, 4);
            }
            spawnParts(game.head.x, game.head.y, 14, ['#5cbf6a', '#ffd75e', '#fff'], 260, 500, 5);
        },
    });
    globalThis.__snakedebug = game;
    /* ============ 输入 ============ */
    function toGame(e) {
        const rect = canvas.getBoundingClientRect();
        return {
            x: (e.clientX - rect.left) / rect.width * W,
            y: (e.clientY - rect.top) / rect.height * H,
        };
    }
    function tryStart() {
        const now = performance.now();
        if (game.phase === 'ready') {
            game.start();
        }
        else if (game.phase === 'dead' && now - endAt > 600) {
            game.reset((Date.now() % 2147483000) + 1);
            readySince = performance.now();
            game.start();
            parts.length = 0;
            eatPops = [];
        }
    }
    canvas.addEventListener('mousemove', (e) => {
        const p = toGame(e);
        game.setHeadTarget(p.x, p.y);
    });
    canvas.addEventListener('pointerdown', (e) => {
        ensureAudio();
        tryStart();
        const p = toGame(e);
        game.setHeadTarget(p.x, p.y);
    });
    canvas.addEventListener('pointermove', (e) => {
        const p = toGame(e);
        game.setHeadTarget(p.x, p.y);
    });
    window.addEventListener('keydown', (e) => {
        ensureAudio();
        if (e.code === 'Space' || e.code === 'Enter')
            tryStart();
        if (e.code === 'Space')
            e.preventDefault();
    });
    /* ============ 画布自适应 ============ */
    function fit() {
        const scale = Math.min(innerWidth / W, innerHeight / H);
        canvas.style.width = `${Math.floor(W * scale)}px`;
        canvas.style.height = `${Math.floor(H * scale)}px`;
    }
    window.addEventListener('resize', fit);
    fit();
    /* ============ 工具 ============ */
    function rr(x, y, w, h, r) {
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function')
            ctx.roundRect(x, y, w, h, r);
        else
            ctx.rect(x, y, w, h);
        ctx.fill();
    }
    function textShadow(s, x, y) {
        ctx.fillStyle = 'rgba(0,0,0,0.45)';
        ctx.fillText(s, x + 2, y + 3);
    }
    const clampv = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
    /* ============ 渲染：背景 ============ */
    function drawBackground() {
        ctx.fillStyle = bgPattern;
        ctx.fillRect(0, 0, W, H);
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, W, H);
        for (const d of dust) {
            d.y -= d.v / 60;
            if (d.y < -10) {
                d.y = H + 10;
                d.x = Math.random() * W;
            }
            ctx.globalAlpha = 0.3;
            ctx.fillStyle = '#7fae9a';
            ctx.fillRect(d.x, d.y, d.s, d.s);
        }
        ctx.globalAlpha = 1;
    }
    /* ============ 渲染：蛇（连续光滑身体） ============ */
    /* 沿历史轨迹按弧长密集采样，k=0 头侧 1 尾侧 */
    function bodySamples() {
        const path = game.renderPath;
        const total = Math.max(game.segs, 1) * CFG.segSpacing;
        const step = Math.max(6, total / 320); // 采样点封顶 ~320
        const pts = [
            { x: game.head.x, y: game.head.y, k: 0 },
        ];
        let need = step;
        let acc = 0;
        for (let i = path.length - 1; i > 0; i--) {
            const a = path[i];
            const b = path[i - 1];
            const L = Math.hypot(b.x - a.x, b.y - a.y);
            if (L <= 1e-6)
                continue;
            while (need <= L && acc + need <= total) {
                const s = need / L;
                pts.push({ x: a.x + (b.x - a.x) * s, y: a.y + (b.y - a.y) * s, k: (acc + need) / total });
                acc += need;
                need = step;
            }
            need -= L;
            acc += L;
            if (acc >= total)
                break;
        }
        return pts;
    }
    const bodyR = (k) => 19 - 10.5 * Math.pow(k, 0.85);
    function drawSnake(now) {
        const pts = bodySamples();
        const n = pts.length;
        // 1) 投影层
        ctx.fillStyle = 'rgba(0,0,0,0.28)';
        for (let i = 0; i < n; i++) {
            const p = pts[i];
            ctx.beginPath();
            ctx.arc(p.x + 4, p.y + 6, bodyR(p.k), 0, Math.PI * 2);
            ctx.fill();
        }
        // 2) 身体：尾 → 头绘制，色相/明度沿体渐变（烧尾段转火色）
        const burnK = game.burning ? 0.82 : 2;
        for (let i = n - 1; i >= 0; i--) {
            const p = pts[i];
            const r = bodyR(p.k);
            if (game.burning && p.k > burnK) {
                const b = (p.k - burnK) / (1 - burnK);
                ctx.fillStyle = `hsl(${26 - b * 14}, 92%, ${62 - b * 16}%)`;
            }
            else {
                const hue = 130 - 34 * p.k;
                const light = 41 - 15 * p.k;
                ctx.fillStyle = `hsl(${hue}, 50%, ${light}%)`;
            }
            ctx.beginPath();
            ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
            ctx.fill();
        }
        // 3) 背脊高光线（沿中心线的细亮线）
        if (n > 1) {
            ctx.strokeStyle = 'rgba(220,255,230,0.14)';
            ctx.lineWidth = 3;
            ctx.lineJoin = 'round';
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(pts[0].x, pts[0].y);
            for (let i = 1; i < n; i++)
                ctx.lineTo(pts[i].x, pts[i].y);
            ctx.stroke();
        }
        // 4) 头（朝向运动方向的椭圆 + 五官）
        const q1 = pts[1] || { x: game.head.x, y: game.head.y + 1 };
        let dx = game.head.x - q1.x;
        let dy = game.head.y - q1.y;
        const dlen = Math.hypot(dx, dy) || 1;
        dx /= dlen;
        dy /= dlen;
        ctx.save();
        ctx.translate(game.head.x, game.head.y);
        ctx.rotate(Math.atan2(dy, dx));
        const g = ctx.createRadialGradient(-6, -6, 5, 0, 0, HEAD_R * 1.2);
        g.addColorStop(0, '#8fe89a');
        g.addColorStop(1, '#3f9e54');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.ellipse(3, 0, HEAD_R * 1.18, HEAD_R * 0.94, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#1d4729';
        ctx.lineWidth = 2.5;
        ctx.stroke();
        // 吐信子（周期性，从吻部向前）
        const tonguePhase = (now / 1000) % 1.9;
        if (tonguePhase < 0.34) {
            const ext = Math.sin(tonguePhase / 0.34 * Math.PI) * 24;
            const tx = HEAD_R * 1.1 + ext;
            ctx.strokeStyle = '#ff4d5e';
            ctx.lineWidth = 3;
            ctx.beginPath();
            ctx.moveTo(HEAD_R * 0.8, 0);
            ctx.lineTo(tx, 0);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(tx, 0);
            ctx.lineTo(tx + 7, -4.5);
            ctx.moveTo(tx, 0);
            ctx.lineTo(tx + 7, 4.5);
            ctx.stroke();
        }
        // 眼睛（朝前两侧，周期眨眼）
        const blink = (now / 1000) % 4.1 < 0.14;
        for (const side of [-1, 1]) {
            const ex = 5, ey = side * 10.5;
            if (blink) {
                ctx.strokeStyle = '#1d4729';
                ctx.lineWidth = 2.4;
                ctx.beginPath();
                ctx.moveTo(ex - 5, ey);
                ctx.lineTo(ex + 5, ey);
                ctx.stroke();
            }
            else {
                ctx.fillStyle = '#fff';
                ctx.beginPath();
                ctx.arc(ex, ey, 7.2, 0, Math.PI * 2);
                ctx.fill();
                ctx.fillStyle = '#152218';
                ctx.beginPath();
                ctx.arc(ex + 2.6, ey, 3.5, 0, Math.PI * 2);
                ctx.fill();
            }
        }
        // 饿急冒汗
        if (game.hunger < 28 && game.phase === 'playing') {
            const t = (now / 300) % 2;
            if (t < 1.5) {
                ctx.fillStyle = 'rgba(130,200,255,0.85)';
                ctx.beginPath();
                ctx.arc(-4, -HEAD_R - 4 - t * 10, 3.2, 0, Math.PI * 2);
                ctx.fill();
            }
        }
        ctx.restore();
        // 5) 烧尾火焰
        if (game.burning && n > 0) {
            const tail = pts[n - 1];
            for (let i = 0; i < 3; i++) {
                const a = now / 90 + i * 2.1;
                const fx = tail.x + Math.cos(a) * 8;
                const fy = tail.y - 6 - Math.abs(Math.sin(a * 1.3)) * 10;
                ctx.fillStyle = i % 2 ? 'rgba(255,170,60,0.85)' : 'rgba(255,90,50,0.8)';
                ctx.beginPath();
                ctx.arc(fx, fy, 7 - i * 1.5, 0, Math.PI * 2);
                ctx.fill();
            }
        }
    }
    /* ============ 渲染：食物 ============ */
    const FOOD_R = 15;
    function drawFood(now) {
        const f = game.food;
        if (!f)
            return;
        const pulse = 0.85 + 0.15 * Math.sin(now / 160);
        if (f.type === 'normal') {
            ctx.fillStyle = 'rgba(255,90,90,0.16)';
            ctx.beginPath();
            ctx.arc(f.x, f.y, 30 * pulse, 0, Math.PI * 2);
            ctx.fill();
            const g = ctx.createRadialGradient(f.x - 4, f.y - 5, 3, f.x, f.y, FOOD_R);
            g.addColorStop(0, '#ff8a8a');
            g.addColorStop(1, '#d43a3a');
            ctx.fillStyle = g;
            ctx.beginPath();
            ctx.arc(f.x, f.y, FOOD_R * pulse, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = 'rgba(255,255,255,0.5)';
            ctx.beginPath();
            ctx.arc(f.x - 5, f.y - 5, 4, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#4caf6d';
            ctx.beginPath();
            ctx.ellipse(f.x + 7, f.y - 13, 7, 3.5, -0.6, 0, Math.PI * 2);
            ctx.fill();
        }
        else {
            const life = 1 - f.t / CFG.goldenLife;
            const blink = f.t > CFG.goldenLife - 1 && (now / 120) % 2 < 1;
            if (!blink) {
                ctx.fillStyle = 'rgba(255,215,0,0.2)';
                ctx.beginPath();
                ctx.arc(f.x, f.y, 34 * pulse, 0, Math.PI * 2);
                ctx.fill();
                const g = ctx.createRadialGradient(f.x - 4, f.y - 5, 3, f.x, f.y, FOOD_R + 2);
                g.addColorStop(0, '#fff3b0');
                g.addColorStop(1, '#e8a20c');
                ctx.fillStyle = g;
                ctx.beginPath();
                ctx.arc(f.x, f.y, (FOOD_R + 2) * pulse, 0, Math.PI * 2);
                ctx.fill();
                ctx.strokeStyle = 'rgba(255,255,255,0.75)';
                ctx.lineWidth = 2;
                for (let k = 0; k < 4; k++) {
                    const a = now / 700 + k * Math.PI / 2;
                    ctx.beginPath();
                    ctx.moveTo(f.x + Math.cos(a) * 18, f.y + Math.sin(a) * 18);
                    ctx.lineTo(f.x + Math.cos(a) * 26, f.y + Math.sin(a) * 26);
                    ctx.stroke();
                }
                ctx.strokeStyle = 'rgba(255,215,0,0.9)';
                ctx.lineWidth = 3;
                ctx.beginPath();
                ctx.arc(f.x, f.y, 24, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * life);
                ctx.stroke();
            }
        }
    }
    function drawParts() {
        for (const p of parts) {
            const a = 1 - p.life / p.max;
            ctx.globalAlpha = a * 0.9;
            ctx.fillStyle = p.color;
            ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
        }
        ctx.globalAlpha = 1;
    }
    function drawPops(now) {
        for (let i = eatPops.length - 1; i >= 0; i--) {
            const p = eatPops[i];
            const k = (now - p.t) / 700;
            if (k >= 1) {
                eatPops.splice(i, 1);
                continue;
            }
            ctx.globalAlpha = 1 - k;
            ctx.textAlign = 'center';
            ctx.font = `bold 34px ${FONT}`;
            textShadow(p.text, p.x, p.y - 14 - k * 36);
            ctx.fillStyle = p.text === '+3' ? '#ffd700' : '#ffffff';
            ctx.fillText(p.text, p.x, p.y - 14 - k * 36);
            ctx.textAlign = 'left';
            ctx.globalAlpha = 1;
        }
    }
    /* ============ 渲染：顶部 HUD 面板（0~158 保留区） ============ */
    function drawTopPanel(now) {
        const g = ctx.createLinearGradient(0, 0, 0, PANEL_H);
        g.addColorStop(0, 'rgba(7,14,10,0.88)');
        g.addColorStop(1, 'rgba(7,14,10,0.55)');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, W, PANEL_H);
        ctx.fillStyle = 'rgba(127,190,160,0.28)';
        ctx.fillRect(0, PANEL_H - 2, W, 2);
        // 左：分数
        const scoreStr = String(game.score);
        ctx.font = `bold 52px ${FONT}`;
        textShadow(scoreStr, 26, 66);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(scoreStr, 26, 66);
        ctx.font = `22px ${FONT}`;
        ctx.fillStyle = '#8fae9a';
        ctx.fillText('颗', 26 + ctx.measureText(scoreStr).width + 32, 64);
        // 左下：段位徽章
        const rank = rankFor(game.score);
        ctx.font = `bold 24px ${FONT}`;
        const label = `${rank.name} · ${rank.title}`;
        const lw = ctx.measureText(label).width + 28;
        const lg = ctx.createLinearGradient(26, 0, 26 + lw, 0);
        lg.addColorStop(0, rank.color);
        lg.addColorStop(1, 'rgba(255,255,255,0.25)');
        ctx.fillStyle = lg;
        rr(26, 86, lw, 38, 19);
        ctx.fillStyle = '#171b22';
        ctx.fillText(label, 40, 112);
        // 中：饥饿条（文字在条内）
        const bw = 420, bh = 24;
        const bx = W / 2 - bw / 2, by = 44;
        ctx.fillStyle = 'rgba(255,255,255,0.08)';
        rr(bx, by, bw, bh, 12);
        const ratio = clampv(game.hunger / CFG.hungerMax, 0, 1);
        const hot = game.burning && (now / 140) % 2 < 1;
        const fg = ctx.createLinearGradient(bx, 0, bx + bw, 0);
        if (ratio > 0.45) {
            fg.addColorStop(0, '#67d97a');
            fg.addColorStop(1, '#3fae56');
        }
        else if (ratio > 0.2) {
            fg.addColorStop(0, '#f2c14e');
            fg.addColorStop(1, '#e0a12c');
        }
        else {
            fg.addColorStop(0, hot ? '#ff8a8a' : '#ff5d5d');
            fg.addColorStop(1, hot ? '#e05252' : '#c43a3a');
        }
        ctx.fillStyle = fg;
        rr(bx, by, Math.max(bw * ratio, 1), bh, 12);
        ctx.font = `bold 17px ${FONT}`;
        ctx.textAlign = 'center';
        ctx.fillStyle = '#12241a';
        ctx.fillText(game.burning ? '烧尾中！快吃！' : '饥饿', bx + bw / 2, by + 17);
        ctx.textAlign = 'left';
        // 右：纪录
        ctx.textAlign = 'right';
        ctx.font = `bold 26px ${FONT}`;
        ctx.fillStyle = '#8fae9a';
        ctx.fillText(`纪录 ${best}`, W - 26, 70);
        ctx.font = `20px ${FONT}`;
        ctx.fillStyle = '#6e8a78';
        ctx.fillText(`身长 ${game.nodes.length + 1} 节`, W - 26, 104);
        ctx.textAlign = 'left';
    }
    function dim(alpha) {
        ctx.fillStyle = `rgba(6,12,9,${alpha})`;
        ctx.fillRect(0, 0, W, H);
    }
    /* ============ 渲染：封面插画（波浪小蛇） ============ */
    function drawCuteSnake(cx, cy, s, now) {
        ctx.save();
        ctx.translate(cx, cy);
        ctx.scale(s, s);
        ctx.beginPath();
        for (let i = 0; i <= 40; i++) {
            const x = -160 + i * 8;
            const y = Math.sin(i / 4 + now / 500) * 18;
            if (i === 0)
                ctx.moveTo(x, y);
            else
                ctx.lineTo(x, y);
        }
        ctx.strokeStyle = '#1d4729';
        ctx.lineWidth = 30;
        ctx.lineCap = 'round';
        ctx.stroke();
        ctx.strokeStyle = '#3f9e54';
        ctx.lineWidth = 24;
        ctx.stroke();
        ctx.strokeStyle = 'rgba(220,255,230,0.15)';
        ctx.lineWidth = 5;
        ctx.stroke();
        const hy = Math.sin(40 / 4 + now / 500) * 18;
        const g = ctx.createRadialGradient(160 - 8, hy - 8, 5, 160, hy, 24);
        g.addColorStop(0, '#8fe89a');
        g.addColorStop(1, '#3f9e54');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.ellipse(160, hy, 25, 21, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.arc(166, hy - 7, 6, 0, Math.PI * 2);
        ctx.arc(152, hy - 9, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#152218';
        ctx.beginPath();
        ctx.arc(167, hy - 7, 2.6, 0, Math.PI * 2);
        ctx.arc(153, hy - 9, 2.2, 0, Math.PI * 2);
        ctx.fill();
        const tp = (now / 1000) % 1.6;
        if (tp < 0.3) {
            ctx.strokeStyle = '#ff4d5e';
            ctx.lineWidth = 3;
            ctx.beginPath();
            ctx.moveTo(182, hy);
            ctx.lineTo(184 + tp / 0.3 * 14, hy);
            ctx.stroke();
        }
        ctx.restore();
    }
    /* ============ 渲染：开始 / 结算 ============ */
    function drawReady(now) {
        dim(0.7);
        ctx.textAlign = 'center';
        ctx.font = `bold 96px ${FONT}`;
        const tg = ctx.createLinearGradient(0, 380, 0, 450);
        tg.addColorStop(0, '#ffffff');
        tg.addColorStop(1, '#7fae9a');
        textShadow('鼻尖贪吃蛇', W / 2, 440);
        ctx.fillStyle = tg;
        ctx.fillText('鼻尖贪吃蛇', W / 2, 440);
        drawCuteSnake(W / 2, 520, 1, now);
        ctx.font = `30px ${FONT}`;
        ctx.fillStyle = '#9aa4b8';
        ctx.fillText('鼠标 / 手指移动 = 蛇头（正式版：你的鼻尖）', W / 2, 620);
        ctx.fillStyle = 'rgba(255,255,255,0.06)';
        rr(W / 2 - 310, 660, 620, 132, 18);
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(W / 2 - 310, 660, 620, 132);
        ctx.font = `25px ${FONT}`;
        ctx.fillStyle = '#c3cbd8';
        ctx.fillText('吃豆长大 · 顶部饥饿条空了会从尾巴开始烧', W / 2, 702);
        ctx.fillText('别把脸停在自己身上 · 金豆 3.5 秒内吃到 +3', W / 2, 740);
        const pulse = 0.6 + 0.4 * Math.sin(now / 300);
        ctx.globalAlpha = pulse;
        ctx.font = `bold 40px ${FONT}`;
        ctx.fillStyle = '#ffd75e';
        textShadow('点击 / 空格 开始', W / 2, 850);
        ctx.fillText('点击 / 空格 开始', W / 2, 850);
        ctx.globalAlpha = 1;
        const pop = Math.min(1, Math.max(0, (now - readySince) / 600));
        for (let i = 0; i < RANKS.length; i++) {
            const d = clampv(pop * RANKS.length - i, 0, 1);
            const cx0 = 45 + i * 90;
            const cy0 = 950 + (1 - d) * 26;
            ctx.globalAlpha = d;
            ctx.fillStyle = RANKS[i].color;
            ctx.beginPath();
            ctx.arc(cx0, cy0, 24 * (0.6 + 0.4 * d), 0, Math.PI * 2);
            ctx.fill();
            ctx.font = `20px ${FONT}`;
            ctx.fillStyle = '#c3cbd8';
            ctx.fillText(RANKS[i].name, cx0, cy0 + 54);
            ctx.globalAlpha = 1;
        }
        ctx.textAlign = 'left';
    }
    function drawMedal(rank, cx, cy, r, now) {
        ctx.strokeStyle = rank.color;
        ctx.lineWidth = r * 0.16;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = '#c0392b';
        ctx.beginPath();
        ctx.moveTo(cx - r * 0.5, cy + r * 0.75);
        ctx.lineTo(cx - r * 0.15, cy + r * 0.75);
        ctx.lineTo(cx - r * 0.32, cy + r * 1.35);
        ctx.lineTo(cx - r * 0.68, cy + r * 1.1);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(cx + r * 0.5, cy + r * 0.75);
        ctx.lineTo(cx + r * 0.15, cy + r * 0.75);
        ctx.lineTo(cx + r * 0.32, cy + r * 1.35);
        ctx.lineTo(cx + r * 0.68, cy + r * 1.1);
        ctx.closePath();
        ctx.fill();
        const pulse = 0.9 + 0.1 * Math.sin(now / 300);
        const g = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.3, r * 0.2, cx, cy, r);
        const n = parseInt(rank.color.slice(1), 16);
        g.addColorStop(0, `rgb(${Math.min(255, ((n >> 16) & 255) + 70)},${Math.min(255, ((n >> 8) & 255) + 70)},${Math.min(255, (n & 255) + 70)})`);
        g.addColorStop(1, rank.color);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(cx, cy, r * pulse, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#171b22';
        ctx.textAlign = 'center';
        ctx.font = `bold ${Math.floor(r * 0.62)}px ${FONT}`;
        ctx.fillText(rank.name, cx, cy + r * 0.22);
        ctx.textAlign = 'left';
    }
    function drawEnd(now) {
        const rank = rankFor(game.score);
        dim(0.8);
        const cause = game.deathCause === 'bite' ? '回头咬到了自己，蛇界之耻' : '活活饿到烧没了';
        ctx.textAlign = 'center';
        ctx.font = `26px ${FONT}`;
        ctx.fillStyle = '#ff8a8a';
        ctx.fillText(cause, W / 2, 246);
        drawMedal(rank, W / 2, 350, 74, now);
        ctx.font = `bold 56px ${FONT}`;
        const tg = ctx.createLinearGradient(0, 460, 0, 520);
        tg.addColorStop(0, '#ffffff');
        tg.addColorStop(1, rank.color);
        textShadow(`${rank.name} · ${rank.title}`, W / 2, 500);
        ctx.fillStyle = tg;
        ctx.fillText(`${rank.name} · ${rank.title}`, W / 2, 500);
        ctx.font = `italic 30px ${FONT}`;
        ctx.fillStyle = '#c3cbd8';
        ctx.fillText(`“${rank.quip}”`, W / 2, 560);
        ctx.font = `bold 36px ${FONT}`;
        ctx.fillStyle = '#ffd75e';
        ctx.fillText(`本局 ${game.score} 颗 · 纪录 ${best}`, W / 2, 660);
        const pulse = 0.6 + 0.4 * Math.sin(now / 300);
        ctx.globalAlpha = pulse;
        ctx.font = `bold 38px ${FONT}`;
        ctx.fillStyle = '#ffffff';
        textShadow('点击 / 空格 再来一次', W / 2, 775);
        ctx.fillText('点击 / 空格 再来一次', W / 2, 775);
        ctx.globalAlpha = 1;
        ctx.textAlign = 'left';
    }
    /* ============ 主渲染 ============ */
    function render(now) {
        let sx = 0, sy = 0;
        if (shake > 0.3 && game.phase !== 'ready') {
            const k = clampv(1 - (now - shakeT) / 400, 0, 1);
            sx = (Math.random() - 0.5) * shake * k * 2;
            sy = (Math.random() - 0.5) * shake * k * 2;
        }
        else
            shake = 0;
        ctx.save();
        ctx.translate(sx, sy);
        drawBackground();
        drawFood(now);
        drawSnake(now);
        drawParts();
        drawPops(now);
        ctx.restore();
        drawTopPanel(now); // 面板最后画：蛇经过顶部时被面板遮住，不穿帮
        if (game.phase === 'ready')
            drawReady(now);
        else if (game.phase === 'dead')
            drawEnd(now);
    }
    /* ============ 主循环 ============ */
    let last = performance.now();
    function frame(now) {
        const dt = Math.min(0.033, (now - last) / 1000);
        last = now;
        game.update(dt);
        stepParts(dt);
        render(now);
        requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
})();
