"use strict";
/* 《下一百层》浏览器适配层：canvas 渲染 + 键盘/触屏输入 + 音效
 * 性能要点：背景砖墙缓存为 pattern、每帧不用 shadowBlur、粒子池固定上限
 * (像塑版会用 Game2D 的 onUpdate / 触摸事件替换本文件) */
(function () {
    const { Game, CFG, RANKS, rankFor } = globalThis.__G100;
    const canvas = document.getElementById('game');
    const ctx = canvas.getContext('2d');
    const FONT = '"Segoe UI", "Microsoft YaHei", sans-serif';
    const W = CFG.W, H = CFG.H;
    /* ============ 背景缓存：砖墙 pattern（1280px 高的滚动循环瓦片） ============ */
    const bgTile = document.createElement('canvas');
    bgTile.width = W;
    bgTile.height = 128; // 两行砖，保证奇偶错缝循环
    {
        const b = bgTile.getContext('2d');
        b.fillStyle = '#1a2231';
        b.fillRect(0, 0, W, 128);
        for (let row = 0; row < 2; row++) {
            const y = row * 64;
            b.fillStyle = '#20293a';
            b.fillRect(0, y, W, 58);
            b.fillStyle = '#151b28';
            b.fillRect(0, y + 58, W, 6);
            const off = row % 2 === 0 ? 0 : 60;
            b.fillStyle = '#151b28';
            for (const sx of [off + 130, off + 340, off + 550])
                b.fillRect(sx, y, 6, 58);
            b.fillStyle = 'rgba(255,255,255,0.025)';
            b.fillRect(0, y, W, 2);
        }
    }
    const bgPattern = ctx.createPattern(bgTile, 'repeat');
    const bgGrad = ctx.createLinearGradient(0, 0, 0, H); // 屏幕级明暗（一次创建复用）
    bgGrad.addColorStop(0, 'rgba(10,14,22,0.55)');
    bgGrad.addColorStop(0.45, 'rgba(10,14,22,0)');
    bgGrad.addColorStop(1, 'rgba(6,9,15,0.5)');
    /* ============ 状态 ============ */
    let best = Number(localStorage.getItem('g100.best') || 0);
    let toast = null;
    let landAt = 0;
    let endAt = 0;
    let shake = 0; // 屏震强度
    let shakeT = 0;
    /* ============ 音效 ============ */
    let ac = null;
    function ensureAudio() {
        if (ac)
            return;
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (Ctor)
            ac = new Ctor();
    }
    function beep(f0, f1, dur, type, vol = 0.12) {
        if (!ac)
            return;
        if (ac.state === 'suspended')
            void ac.resume();
        const o = ac.createOscillator();
        const g = ac.createGain();
        o.type = type;
        o.frequency.setValueAtTime(f0, ac.currentTime);
        o.frequency.exponentialRampToValueAtTime(Math.max(30, f1), ac.currentTime + dur);
        g.gain.setValueAtTime(vol, ac.currentTime);
        g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + dur);
        o.connect(g).connect(ac.destination);
        o.start();
        o.stop(ac.currentTime + dur + 0.02);
    }
    /* 噪声缓冲（白噪声 0.2s，一次性生成复用） */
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
    function noiseHit(freq, dur, vol, rate, q = 1.1) {
        if (!ac)
            return;
        if (ac.state === 'suspended')
            void ac.resume();
        const src = ac.createBufferSource();
        src.buffer = getNoise();
        src.playbackRate.value = rate;
        const f = ac.createBiquadFilter();
        f.type = 'bandpass';
        f.frequency.value = freq;
        f.Q.value = q;
        const g = ac.createGain();
        g.gain.setValueAtTime(vol, ac.currentTime);
        g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + dur);
        src.connect(f).connect(g).connect(ac.destination);
        src.start();
        src.stop(ac.currentTime + dur + 0.02);
    }
    /* 碎裂板：踩上去的脆裂声（高频带通） */
    function sfxCrack() { noiseHit(2600, 0.12, 0.3, 1.0 + Math.random() * 0.25, 1.4); }
    /* 碎裂板：塌掉的闷碎响（低频 + 慢放） */
    function sfxShatter() {
        noiseHit(340, 0.3, 0.34, 0.55, 0.8);
        beep(90, 40, 0.22, 'square', 0.1);
    }
    const parts = [];
    const MAX_P = 160;
    function spawnParts(x, y, n, colors, spd, grav, size = 4) {
        for (let i = 0; i < n && parts.length < MAX_P; i++) {
            const a = Math.random() * Math.PI * 2;
            const s = spd * (0.4 + Math.random() * 0.6);
            parts.push({
                x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s - spd * 0.3,
                life: 0, max: 0.5 + Math.random() * 0.4,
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
    function drawParts(cam) {
        for (const p of parts) {
            const a = 1 - p.life / p.max;
            ctx.globalAlpha = a * 0.9;
            ctx.fillStyle = p.color;
            ctx.fillRect(p.x - p.size / 2, p.y - cam - p.size / 2, p.size, p.size);
        }
        ctx.globalAlpha = 1;
    }
    /* 环境浮尘（固定 26 粒，世界坐标缓慢上漂 → 视差感） */
    const dust = [];
    for (let i = 0; i < 26; i++) {
        dust.push({ x: Math.random() * W, y: Math.random() * H, s: 1.5 + Math.random() * 2.5, v: 14 + Math.random() * 26 });
    }
    /* ============ 游戏实例 ============ */
    const game = new Game({
        onDeath: (floor, rank) => {
            endAt = performance.now();
            best = Math.max(best, floor);
            localStorage.setItem('g100.best', String(best));
            beep(220, 48, 0.5, 'sawtooth', 0.2);
            toast = null;
            shake = 14;
            shakeT = performance.now();
            spawnParts(game.player.x + game.player.w / 2, game.player.y + game.player.h / 2, 26, ['#ffd75e', '#ff9a62', '#e05252', '#ffffff'], 260, 900, 5);
        },
        onWin: (floor, rank) => {
            endAt = performance.now();
            best = Math.max(best, floor);
            localStorage.setItem('g100.best', String(best));
            [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => beep(f, f, 0.14, 'triangle', 0.16), i * 120));
            toast = null;
            for (let i = 0; i < 5; i++) {
                setTimeout(() => spawnParts(Math.random() * W, camTop0() + Math.random() * H * 0.5, 18, ['#ffd700', '#fff3b0', '#ff9a62'], 300, 500, 5), i * 350);
            }
        },
        onSpeedUp: (floor, speed) => {
            toast = { text: `第 ${floor} 层 · 提速！`, t: performance.now() };
            beep(660, 990, 0.1, 'square', 0.09);
        },
        onLand: (floor, type) => {
            landAt = performance.now();
            if (type === 'crumble') {
                sfxCrack(); // 碎裂板：脆裂声，区别于普通落地
            }
            else {
                beep(190, 150, 0.05, 'square', 0.05);
            }
            shake = Math.min(shake + 2.5, 4);
            shakeT = performance.now();
            spawnParts(game.player.x + game.player.w / 2, game.player.y + game.player.h, 8, type === 'crumble' ? ['#e2a94d', '#8f6420'] : ['#9aa4b8', '#c3cbd8'], 110, 350, 3.5);
        },
        onCrumble: (x, y) => {
            sfxShatter(); // 塌掉瞬间：闷碎响
            spawnParts(x, y, 12, ['#e2a94d', '#c98a3a', '#8f6420'], 170, 800, 4.5);
        },
    });
    globalThis.__g100debug = game; // 调试/测试句柄
    function camTop0() { return game.camTop; }
    /* ============ 输入 ============ */
    const keys = { left: false, right: false };
    const pointers = new Map();
    function syncInput() {
        game.input.left = keys.left || [...pointers.values()].includes('left');
        game.input.right = keys.right || [...pointers.values()].includes('right');
    }
    function tryStart() {
        const now = performance.now();
        if (game.phase === 'ready') {
            game.start();
        }
        else if ((game.phase === 'dead' || game.phase === 'win') && now - endAt > 600) {
            game.reset((Date.now() % 2147483000) + 1);
            game.start();
            toast = null;
            parts.length = 0;
        }
    }
    window.addEventListener('keydown', (e) => {
        ensureAudio();
        if (e.code === 'ArrowLeft' || e.code === 'KeyA')
            keys.left = true;
        if (e.code === 'ArrowRight' || e.code === 'KeyD')
            keys.right = true;
        if (e.code === 'Space' || e.code === 'Enter')
            tryStart();
        if (['ArrowLeft', 'ArrowRight', 'Space', 'ArrowUp', 'ArrowDown'].includes(e.code))
            e.preventDefault();
        syncInput();
    });
    window.addEventListener('keyup', (e) => {
        if (e.code === 'ArrowLeft' || e.code === 'KeyA')
            keys.left = false;
        if (e.code === 'ArrowRight' || e.code === 'KeyD')
            keys.right = false;
        syncInput();
    });
    function sideOf(e) {
        const rect = canvas.getBoundingClientRect();
        return (e.clientX - rect.left) / rect.width < 0.5 ? 'left' : 'right';
    }
    canvas.addEventListener('pointerdown', (e) => {
        ensureAudio();
        tryStart();
        pointers.set(e.pointerId, sideOf(e));
        syncInput();
    });
    canvas.addEventListener('pointermove', (e) => {
        if (pointers.has(e.pointerId)) {
            pointers.set(e.pointerId, sideOf(e));
            syncInput();
        }
    });
    const lift = (e) => { pointers.delete(e.pointerId); syncInput(); };
    canvas.addEventListener('pointerup', lift);
    canvas.addEventListener('pointercancel', lift);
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
    /* ============ 渲染 ============ */
    function drawBackground(cam) {
        const pc = cam * 0.6; // 背景视差 0.6 倍
        ctx.save();
        ctx.translate(0, -(pc % 128));
        ctx.fillStyle = bgPattern;
        ctx.fillRect(0, -128, W, H + 256);
        ctx.restore();
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, W, H);
        // 环境浮尘（世界坐标）
        for (const d of dust) {
            const sy = ((d.y - cam * 0.35) % (H + 40) + H + 40) % (H + 40) - 20;
            ctx.globalAlpha = 0.35;
            ctx.fillStyle = '#8fa3c8';
            ctx.fillRect(d.x, sy, d.s, d.s);
        }
        ctx.globalAlpha = 1;
    }
    function drawCeiling(cam, now) {
        const cy = game.ceilingY - cam;
        if (cy <= 0)
            return;
        const pulse = 0.75 + 0.25 * Math.sin(now / 160);
        const g = ctx.createLinearGradient(0, 0, 0, Math.max(cy, 1));
        g.addColorStop(0, '#58121f');
        g.addColorStop(1, '#a12736');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, W, Math.max(cy - 14, 0));
        // 顶部危险发光条
        ctx.fillStyle = `rgba(255,70,90,${0.18 * pulse})`;
        ctx.fillRect(0, 0, W, 26);
        // 锯齿
        ctx.fillStyle = `rgb(255,${Math.floor(70 + 40 * pulse)},${Math.floor(95 + 30 * pulse)})`;
        const tooth = 26;
        for (let x = -tooth; x < W + tooth; x += tooth) {
            ctx.beginPath();
            ctx.moveTo(x, cy - 14);
            ctx.lineTo(x + tooth / 2, cy + 10);
            ctx.lineTo(x + tooth, cy - 14);
            ctx.closePath();
            ctx.fill();
        }
    }
    function platColors(type) {
        switch (type) {
            case 'move': return ['#5fa2ec', '#2d5f9e'];
            case 'crumble': return ['#e2a94d', '#8f6420'];
            default: return ['#8f9ab3', '#5b6478'];
        }
    }
    function drawPlatform(q, cam, now) {
        const sy = q.y - cam;
        if (sy < -80 || sy > H + 80)
            return;
        let x = q.x;
        if (q.type === 'crumble' && q.crumbleT >= 0) {
            x += Math.sin(now * 0.05) * 3;
        }
        if (q.type === 'spike') {
            // 底座
            const g = ctx.createLinearGradient(0, sy, 0, sy + q.h);
            g.addColorStop(0, '#8a3a3a');
            g.addColorStop(1, '#57201f');
            ctx.fillStyle = g;
            rr(x, sy, q.w, q.h, 5);
            // 尖刺：按宽度取整数量并整排居中，保证不越出平台边缘
            ctx.fillStyle = '#ff4d5e';
            const tooth = 18;
            const count = Math.max(1, Math.floor((q.w - 10) / tooth));
            const start = x + (q.w - count * tooth) / 2;
            for (let k = 0; k < count; k++) {
                const sx = start + k * tooth;
                ctx.beginPath();
                ctx.moveTo(sx, sy);
                ctx.lineTo(sx + tooth / 2, sy - 13);
                ctx.lineTo(sx + tooth, sy);
                ctx.closePath();
                ctx.fill();
            }
            // 刺尖微光（对齐刺尖）
            ctx.fillStyle = 'rgba(255,120,130,0.5)';
            for (let k = 0; k < count; k++) {
                ctx.fillRect(start + k * tooth + tooth / 2 - 1, sy - 13, 2, 3);
            }
            return;
        }
        const [c0, c1] = platColors(q.type);
        // 投影
        ctx.fillStyle = 'rgba(0,0,0,0.35)';
        rr(x + 3, sy + 6, q.w, q.h, 6);
        // 本体渐变
        const g = ctx.createLinearGradient(0, sy, 0, sy + q.h);
        g.addColorStop(0, q.type === 'crumble' && q.crumbleT >= 0 ? '#ff8a3d' : c0);
        g.addColorStop(1, c1);
        ctx.fillStyle = g;
        rr(x, sy, q.w, q.h, 6);
        // 顶部高光
        ctx.fillStyle = 'rgba(255,255,255,0.28)';
        ctx.fillRect(x + 4, sy + 3, Math.max(q.w - 8, 2), 4);
        if (q.type === 'move') {
            // 箭头按平台宽度分档：宽的双箭头，中等居中单箭头，过小不画（避免溢出突兀）
            const d = Math.sign(q.vx) || 1;
            const chevrons = q.w >= 120 ? 2 : q.w >= 70 ? 1 : 0;
            ctx.fillStyle = 'rgba(255,255,255,0.6)';
            for (let k = 1; k <= chevrons; k++) {
                const cx0 = x + q.w / 2 + (chevrons === 1 ? 0 : d * k * 18);
                ctx.beginPath();
                ctx.moveTo(cx0 - d * 5, sy + 8);
                ctx.lineTo(cx0 + d * 5, sy + 13);
                ctx.lineTo(cx0 - d * 5, sy + 18);
                ctx.closePath();
                ctx.fill();
            }
        }
        if (q.type === 'crumble') {
            ctx.strokeStyle = 'rgba(0,0,0,0.4)';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(x + q.w * 0.3, sy + 4);
            ctx.lineTo(x + q.w * 0.42, sy + 13);
            ctx.lineTo(x + q.w * 0.3, sy + 22);
            ctx.moveTo(x + q.w * 0.7, sy + 4);
            ctx.lineTo(x + q.w * 0.6, sy + 14);
            ctx.stroke();
        }
    }
    /* 下坠拖尾（存最近 5 个世界坐标） */
    const trail = [];
    function drawTrail(cam) {
        const p = game.player;
        if (p.vy < 650 || trail.length < 2)
            return;
        for (let i = 0; i < trail.length; i++) {
            const t = trail[i];
            const a = (i + 1) / trail.length * 0.28;
            ctx.globalAlpha = a;
            ctx.fillStyle = '#ffd75e';
            rr(t.x, t.y - cam, p.w, p.h, 12);
        }
        ctx.globalAlpha = 1;
    }
    function drawPlayer(cam, now) {
        const p = game.player;
        const py = p.y - cam;
        if (py < -120 || py > H + 120)
            return;
        const sinceLand = (now - landAt) / 1000;
        const squash = sinceLand < 0.12 ? 0.86 + 0.14 * (sinceLand / 0.12) : 1;
        const bh = p.h * squash;
        const bw = p.w / squash;
        const bx = p.x + (p.w - bw) / 2;
        const by = py + (p.h - bh);
        const tilt = clamp2(p.vx / 460, -1, 1) * 0.14; // 按水平速度倾斜
        ctx.save();
        ctx.translate(bx + bw / 2, by + bh / 2);
        ctx.rotate(tilt);
        ctx.translate(-bw / 2, -bh / 2);
        // 身体
        const g = ctx.createLinearGradient(0, 0, 0, bh);
        g.addColorStop(0, '#ffe27a');
        g.addColorStop(1, '#f0b429');
        ctx.fillStyle = g;
        ctx.strokeStyle = '#3a2d10';
        ctx.lineWidth = 3;
        rr2(0, 0, bw, bh, 12);
        ctx.stroke();
        // 高光
        ctx.fillStyle = 'rgba(255,255,255,0.35)';
        ctx.fillRect(5, 4, bw - 10, 5);
        // 眼睛（朝向 + 速度偏移）
        const eyeY = bh * 0.35;
        const eyeDx = p.face * 5 + clamp2(p.vx * 0.012, -3, 3);
        for (const ex of [bw * 0.32, bw * 0.68]) {
            ctx.fillStyle = '#fff';
            ctx.beginPath();
            ctx.arc(ex, eyeY, 7.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#222';
            ctx.beginPath();
            ctx.arc(ex + eyeDx, eyeY + 1, 3.4, 0, Math.PI * 2);
            ctx.fill();
        }
        // 嘴
        ctx.strokeStyle = '#3a2d10';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        if (game.phase === 'dead') {
            ctx.moveTo(bw * 0.36, bh * 0.68);
            ctx.lineTo(bw * 0.64, bh * 0.68);
        }
        else {
            ctx.arc(bw / 2, bh * 0.62, bw * 0.16, 0.15 * Math.PI, 0.85 * Math.PI);
        }
        ctx.stroke();
        ctx.restore();
    }
    function clamp2(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
    function rr2(x, y, w, h, r) {
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function')
            ctx.roundRect(x, y, w, h, r);
        else
            ctx.rect(x, y, w, h);
    }
    function drawProgress() {
        // 右侧 100 层进度条：按段位分区着色
        const x = W - 20, y0 = 190, y1 = H - 90, bh = y1 - y0;
        ctx.fillStyle = 'rgba(0,0,0,0.4)';
        rr(x - 3, y0 - 3, 14, bh + 6, 8);
        const zones = RANKS.map(r => ({ min: r.min, color: r.color }));
        for (let i = 0; i < zones.length; i++) {
            const z = zones[i];
            const zMax = i + 1 < zones.length ? zones[i + 1].min : 100;
            const za = y0 + z.min / 100 * bh;
            const zb = y0 + zMax / 100 * bh;
            ctx.globalAlpha = 0.4;
            ctx.fillStyle = z.color;
            ctx.fillRect(x, za, 8, zb - za - 2);
            ctx.globalAlpha = 1;
        }
        // 当前进度亮条 + 刻度
        const prog = Math.min(game.displayFloor, 100) / 100;
        ctx.globalAlpha = 0.95;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(x, y0, 8, prog * bh);
        ctx.globalAlpha = 1;
        ctx.fillStyle = '#ffd75e';
        ctx.fillRect(x - 4, y0 + prog * bh - 2, 16, 4);
    }
    function drawHUD(cam, now) {
        const cy = game.ceilingY - cam;
        const hudY = Math.max(cy + 46, 74);
        const rank = rankFor(game.displayFloor);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.font = `bold 46px ${FONT}`;
        textShadow(`第 ${game.displayFloor} 层`, 24, hudY);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(`第 ${game.displayFloor} 层`, 24, hudY);
        // 段位徽章
        ctx.font = `bold 26px ${FONT}`;
        const label = `${rank.name} · ${rank.title}`;
        const lw = ctx.measureText(label).width + 30;
        const bg = ctx.createLinearGradient(24, 0, 24 + lw, 0);
        bg.addColorStop(0, rank.color);
        bg.addColorStop(1, 'rgba(255,255,255,0.25)');
        ctx.fillStyle = bg;
        rr(24, hudY + 16, lw, 40, 20);
        ctx.fillStyle = '#171b22';
        ctx.fillText(label, 39, hudY + 43);
        // 纪录 + 速度档
        ctx.textAlign = 'right';
        ctx.font = `bold 26px ${FONT}`;
        ctx.fillStyle = '#8a93a8';
        const tier = Math.floor(game.displayFloor / 10);
        ctx.fillText(`纪录 ${best}`, W - 44, hudY + 30);
        ctx.font = `22px ${FONT}`;
        ctx.fillText(`⚡ Lv.${tier}`, W - 44, hudY + 62);
        ctx.textAlign = 'left';
        drawProgress();
        // 提速 toast：横幅滑入
        if (toast && now - toast.t < 1400) {
            const k = now - toast.t;
            const slide = k < 180 ? (1 - k / 180) * -60 : 0;
            const a = Math.min(1, k / 120) * Math.min(1, (1400 - k) / 400);
            ctx.globalAlpha = a;
            const tw = 300;
            const tx = W / 2 - tw / 2 + slide;
            const ty = Math.max(cy + 100, 150);
            const g = ctx.createLinearGradient(tx, 0, tx + tw, 0);
            g.addColorStop(0, '#f0b429');
            g.addColorStop(1, '#ffd75e');
            ctx.fillStyle = g;
            rr(tx, ty, tw, 52, 26);
            ctx.fillStyle = 'rgba(0,0,0,0.25)';
            rr(tx, ty + 40, tw, 12, 6);
            ctx.fillStyle = '#231a05';
            ctx.textAlign = 'center';
            ctx.font = `bold 30px ${FONT}`;
            ctx.fillText(toast.text, W / 2 + slide, ty + 35);
            ctx.textAlign = 'left';
            ctx.globalAlpha = 1;
        }
        // 天花板逼近警告
        const pTop = game.player.y - cam;
        const dist = pTop - cy;
        if (game.phase === 'playing' && dist < 150) {
            const danger = clamp2(1 - dist / 150, 0, 1);
            const grad = ctx.createLinearGradient(0, 0, 0, 260);
            grad.addColorStop(0, `rgba(255,40,60,${0.34 * danger})`);
            grad.addColorStop(1, 'rgba(255,40,60,0)');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, W, 260);
        }
    }
    function dim(alpha) {
        ctx.fillStyle = `rgba(8,10,16,${alpha})`;
        ctx.fillRect(0, 0, W, H);
    }
    function drawMedal(rank, cx, cy, r, now) {
        // 外圈
        ctx.strokeStyle = rank.color;
        ctx.lineWidth = r * 0.16;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.stroke();
        // 缎带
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
        // 主体（渐变 + 呼吸）
        const pulse = 0.9 + 0.1 * Math.sin(now / 300);
        const g = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.3, r * 0.2, cx, cy, r);
        g.addColorStop(0, lighten(rank.color));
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
    function lighten(hex) {
        const n = parseInt(hex.slice(1), 16);
        const r = Math.min(255, ((n >> 16) & 255) + 70);
        const g = Math.min(255, ((n >> 8) & 255) + 70);
        const b = Math.min(255, (n & 255) + 70);
        return `rgb(${r},${g},${b})`;
    }
    function drawReady(now) {
        dim(0.72);
        // 标题（渐变字）
        ctx.textAlign = 'center';
        ctx.font = `bold 106px ${FONT}`;
        const tg = ctx.createLinearGradient(0, 360, 0, 440);
        tg.addColorStop(0, '#ffffff');
        tg.addColorStop(1, '#8fa3c8');
        textShadow('下一百层', W / 2, 408);
        ctx.fillStyle = tg;
        ctx.fillText('下一百层', W / 2, 408);
        ctx.font = `32px ${FONT}`;
        ctx.fillStyle = '#9aa4b8';
        ctx.fillText('是青铜，还是王者？下到底才知道', W / 2, 462);
        // 操作说明卡片
        ctx.fillStyle = 'rgba(255,255,255,0.06)';
        rr(W / 2 - 280, 520, 560, 92, 18);
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(W / 2 - 280, 520, 560, 92);
        ctx.font = `28px ${FONT}`;
        ctx.fillStyle = '#c3cbd8';
        ctx.fillText('← → / A D 移动', W / 2, 560);
        ctx.fillStyle = '#7f8aa0';
        ctx.font = `24px ${FONT}`;
        ctx.fillText('手机：按住屏幕左 / 右半边', W / 2, 592);
        const pulse = 0.6 + 0.4 * Math.sin(now / 300);
        ctx.globalAlpha = pulse;
        ctx.font = `bold 40px ${FONT}`;
        ctx.fillStyle = '#ffd75e';
        textShadow('点击 / 空格 开始', W / 2, 692);
        ctx.fillText('点击 / 空格 开始', W / 2, 692);
        ctx.globalAlpha = 1;
        // 段位阶梯（弹出动画）
        const pop = Math.min(1, Math.max(0, (now - readySince) / 600));
        for (let i = 0; i < RANKS.length; i++) {
            const d = clamp2(pop * RANKS.length - i, 0, 1);
            const cx0 = 45 + i * 90;
            const cy0 = 850 + (1 - d) * 26;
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
    let readySince = performance.now();
    const origReset = game.reset.bind(game);
    game.reset = ((seed) => { readySince = performance.now(); return origReset(seed); });
    function drawEnd(now) {
        const win = game.phase === 'win';
        const rank = win ? rankFor(100) : rankFor(game.displayFloor);
        dim(win ? 0.68 : 0.8);
        // 死因说明
        if (!win) {
            const cause = game.deathCause === 'spike' ? '踩到了不该踩的刺' : '被天花板碾成了纸';
            ctx.textAlign = 'center';
            ctx.font = `26px ${FONT}`;
            ctx.fillStyle = '#ff8a8a';
            ctx.fillText(cause, W / 2, 236);
        }
        drawMedal(rank, W / 2, 340, 74, now);
        ctx.textAlign = 'center';
        ctx.font = `bold 56px ${FONT}`;
        const tg = ctx.createLinearGradient(0, 440, 0, 500);
        tg.addColorStop(0, '#ffffff');
        tg.addColorStop(1, rank.color);
        textShadow(win ? '传奇达成！' : `${rank.name} · ${rank.title}`, W / 2, 486);
        ctx.fillStyle = tg;
        ctx.fillText(win ? '传奇达成！' : `${rank.name} · ${rank.title}`, W / 2, 486);
        ctx.font = `italic 30px ${FONT}`;
        ctx.fillStyle = '#c3cbd8';
        ctx.fillText(`“${rank.quip}”`, W / 2, 548);
        ctx.font = `bold 36px ${FONT}`;
        ctx.fillStyle = '#ffd75e';
        ctx.fillText(win ? `用时 ${game.time.toFixed(1)} 秒 · 纪录 ${best}` : `本局第 ${game.displayFloor} 层 · 纪录 ${best}`, W / 2, 648);
        const pulse = 0.6 + 0.4 * Math.sin(now / 300);
        ctx.globalAlpha = pulse;
        ctx.font = `bold 38px ${FONT}`;
        ctx.fillStyle = '#ffffff';
        textShadow('点击 / 空格 再来一次', W / 2, 768);
        ctx.fillText('点击 / 空格 再来一次', W / 2, 768);
        ctx.globalAlpha = 1;
        ctx.textAlign = 'left';
    }
    function render(now) {
        const cam = game.camTop;
        // 屏震
        let sx = 0, sy = 0;
        if (shake > 0.3 && game.phase !== 'ready') {
            const k = clamp2(1 - (now - shakeT) / 400, 0, 1);
            sx = (Math.random() - 0.5) * shake * k * 2;
            sy = (Math.random() - 0.5) * shake * k * 2;
        }
        else
            shake = 0;
        ctx.save();
        ctx.translate(sx, sy);
        drawBackground(cam);
        for (const q of game.platforms)
            drawPlatform(q, cam, now);
        drawParts(cam);
        drawTrail(cam);
        drawPlayer(cam, now);
        drawCeiling(cam, now);
        ctx.restore();
        drawHUD(cam, now);
        if (game.phase === 'ready')
            drawReady(now);
        else if (game.phase === 'dead' || game.phase === 'win')
            drawEnd(now);
    }
    /* ============ 主循环 ============ */
    let last = performance.now();
    function frame(now) {
        const dt = Math.min(0.033, (now - last) / 1000);
        last = now;
        game.update(dt);
        stepParts(dt);
        // 拖尾采样
        trail.push({ x: game.player.x, y: game.player.y });
        if (trail.length > 5)
            trail.shift();
        if (game.player.vy < 300)
            trail.length = 0;
        render(now);
        requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
})();
