/* ============================================================
 * 《鼻尖贪吃蛇》 核心逻辑（纯 TypeScript，无 DOM 依赖）
 * 后续整体拷进像塑：蛇头输入从"鼠标/手指"换成"鼻尖坐标"即可。
 *
 * 轨迹蛇：头 = 输入目标点（指数平滑 + 限速 + 死区），
 *         身体 = 头走过的历史路径按固定弧长采样出的节点链。
 * 压力系统：饥饿条，归零后蛇尾逐节烧掉，烧到头即死（对应下百层的"天花板"）。
 * 死因：自咬 / 饿到烧尽。
 * ============================================================ */

type Phase = 'ready' | 'playing' | 'dead';
type FoodType = 'normal' | 'golden';
type DeathCause = 'bite' | 'burned';

interface Vec { x: number; y: number }

interface RankDef { min: number; name: string; title: string; quip: string; color: string }

/* 段位表：按分数（吃到豆子数）结算 */
const RANKS: RankDef[] = [
  { min: 0,  name: '青铜', title: '冬眠选手', quip: '蛇：我还没开始饿，你就没了。',           color: '#b08d57' },
  { min: 5,  name: '白银', title: '鼻尖学徒', quip: '头是你的，命是尾巴的。',                 color: '#c8ccd4' },
  { min: 12, name: '黄金', title: '甩尾好手', quip: '有点意思，尾巴都拍手叫好了。',           color: '#e6c35c' },
  { min: 20, name: '铂金', title: '贴脸游走', quip: '脸都快甩出画了，悠着点。',               color: '#7fd4c1' },
  { min: 30, name: '钻石', title: '灵蛇出洞', quip: '这脖子已经不属于你了吧。',               color: '#7fb4ff' },
  { min: 45, name: '星耀', title: '蛇形走位', quip: '对面的蛇头已经放弃了思考。',             color: '#c98bff' },
  { min: 60, name: '王者', title: '贪吃蛇精', quip: '距离成精，就差一口辣的了。',             color: '#ff9a62' },
  { min: 80, name: '传奇', title: '白娘子',   quip: '这蛇已经成精了，建议直接放生。',         color: '#ffd700' },
];

function rankFor(score: number): RankDef {
  let r: RankDef = RANKS[0];
  for (const d of RANKS) if (score >= d.min) r = d;
  return r;
}

/* 数值表：全部集中在此，像塑端按同表调参 */
const CFG = {
  W: 720, H: 1280,
  playTop: 190,              // 顶部 HUD 面板保留区下界（蛇头/食物不进入）
  headR: 24,
  segSpacing: 26,            // 身体节弧长间距
  bodyR0: 20, bodyR1: 11,    // 身体半径：头侧 → 尾侧渐变
  startSegs: 6,
  growPerFood: 2, growPerGolden: 4,

  /* 输入手感（像塑端：鼻尖 [0,1] 坐标 × 映射增益后传入） */
  smooth: 0.35,              // 每帧趋近系数
  deadzone: 3,               // 死区：滤掉呼吸微动
  maxHeadSpeed: 1500,        // 头部限速，防瞬移穿身

  /* 食物 */
  foodR: 15,
  eatDist: 34,
  foodMargin: 70,            // 刷豆离屏幕边缘
  foodAvoid: 110,            // 刷豆离蛇头/蛇身最小距离
  goldenChance: 0.12,
  goldenLife: 3.5,           // 金豆存在秒数

  /* 饥饿烧尾 */
  hungerMax: 100,
  hungerRate0: 5.2,          // 基础掉速 /s
  hungerPerFood: 26,
  hungerPerGolden: 40,
  hungerGrowth: 0.09,        // 每颗豆后饥饿掉速 +0.09/s
  burnInterval: 1.4,         // 烧一节的间隔

  /* 自咬判定 */
  neckImmunity: 8,           // 颈部豁免节数（转弯不误杀）
  biteDist: 17,              // 重叠距离
  biteTime: 0.16,            // 持续重叠超过此时长才算咬（快速划过身体不误杀）
};

interface Food { x: number; y: number; type: FoodType; t: number }

interface Callbacks {
  onEat?: (score: number, type: FoodType, x: number, y: number) => void;
  onDeath?: (score: number, rank: RankDef, cause: DeathCause) => void;
  onBurn?: (x: number, y: number) => void;
  onHungry?: () => void;                    // 饥饿归零瞬间（开始烧尾）
  onSpawn?: (food: Food) => void;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const dist = (a: Vec, b: Vec): number => Math.hypot(a.x - b.x, a.y - b.y);

class SnakeGame {
  phase: Phase = 'ready';
  score = 0;
  time = 0;
  head: Vec = { x: CFG.W / 2, y: CFG.H * 0.6 };
  hunger = CFG.hungerMax;
  burning = false;
  segs = CFG.startSegs;
  nodes: Vec[] = [];          // 本帧身体节点（头之后，按弧长采样）
  food: Food | null = null;
  deathCause: DeathCause | '' = '';
  cb: Callbacks;

  private target: Vec = { x: 0, y: 0 };
  private path: Vec[] = [];   // 历史轨迹，末尾 = 当前头
  private burnT = 0;
  private biteT = 0;
  private rand: () => number = mulberry32(1);

  constructor(cb: Callbacks = {}) {
    this.cb = cb;
    this.reset(1);
  }

  reset(seed: number): void {
    this.rand = mulberry32(seed >>> 0 || 1);
    this.phase = 'ready';
    this.score = 0;
    this.time = 0;
    this.hunger = CFG.hungerMax;
    this.burning = false;
    this.burnT = 0;
    this.segs = CFG.startSegs;
    this.deathCause = '';
    this.head = { x: CFG.W / 2, y: CFG.H * 0.6 };
    this.target = { x: this.head.x, y: this.head.y };
    // 初始身体：拖在头正上方的一条直线
    this.path = [];
    for (let i = this.segs; i >= 1; i--) {
      this.path.push({ x: this.head.x, y: this.head.y - i * CFG.segSpacing });
    }
    this.path.push({ x: this.head.x, y: this.head.y });
    this.nodes = [];
    this.food = null;
    this.spawnFood();
    this.computeNodes();
  }

  start(): void {
    if (this.phase === 'ready') this.phase = 'playing';
  }

  /* 输入：目标点（屏幕坐标）。像塑端 = 鼻尖坐标映射后的值 */
  setHeadTarget(x: number, y: number): void {
    this.target.x = clamp(x, CFG.headR, CFG.W - CFG.headR);
    this.target.y = clamp(y, CFG.playTop, CFG.H - CFG.headR);
  }

  /* 渲染用：历史轨迹（末尾 = 当前头），适配层按弧长密集采样画光滑蛇身 */
  get renderPath(): Vec[] {
    return this.path;
  }

  update(dt: number): void {
    if (this.phase !== 'playing') return;
    dt = Math.min(dt, 0.033);
    this.time += dt;
    this.stepHead(dt);
    this.recordPath();
    this.computeNodes();
    this.stepFood(dt);
    if (this.phase !== 'playing') return;
    this.stepHunger(dt);
    if (this.phase !== 'playing') return;
    this.checkBite(dt);
  }

  /* ---------- 头部：指数平滑 + 死区 + 限速 ---------- */
  private stepHead(dt: number): void {
    const d = dist(this.head, this.target);
    if (d < CFG.deadzone) return;
    const a = 1 - Math.pow(1 - CFG.smooth, dt * 60);
    let nx = this.head.x + (this.target.x - this.head.x) * a;
    let ny = this.head.y + (this.target.y - this.head.y) * a;
    const step = Math.hypot(nx - this.head.x, ny - this.head.y);
    const maxStep = CFG.maxHeadSpeed * dt;
    if (step > maxStep) {
      nx = this.head.x + (nx - this.head.x) / step * maxStep;
      ny = this.head.y + (ny - this.head.y) / step * maxStep;
    }
    this.head.x = clamp(nx, CFG.headR, CFG.W - CFG.headR);
    this.head.y = clamp(ny, CFG.playTop, CFG.H - CFG.headR);
  }

  /* ---------- 路径记录：移动 ≥2px 追加，否则更新末点；按需裁剪 ---------- */
  private recordPath(): void {
    const last = this.path[this.path.length - 1];
    if (dist(this.head, last) >= 2) {
      this.path.push({ x: this.head.x, y: this.head.y });
    } else {
      this.path[this.path.length - 1] = { x: this.head.x, y: this.head.y };
    }
    this.trimPath();
  }

  private trimPath(): void {
    const needArc = (this.segs + 2) * CFG.segSpacing;
    let acc = 0;
    let cut = -1;
    for (let i = this.path.length - 1; i > 0; i--) {
      acc += dist(this.path[i], this.path[i - 1]);
      if (acc > needArc) { cut = i - 1; break; }
    }
    if (cut > 0) this.path.splice(0, cut);
  }

  /* ---------- 身体节点：沿路径从头往回按弧长采样 ---------- */
  private computeNodes(): void {
    this.nodes.length = 0;
    let t = CFG.segSpacing;
    for (let i = this.path.length - 1; i > 0 && this.nodes.length < this.segs; i--) {
      const a = this.path[i];
      const b = this.path[i - 1];
      const L = Math.hypot(b.x - a.x, b.y - a.y);
      if (L <= 1e-6) continue;
      while (t <= L && this.nodes.length < this.segs) {
        const k = t / L;
        this.nodes.push({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
        t += CFG.segSpacing;
      }
      t -= L;
    }
  }

  /* ---------- 食物：刷豆 / 金豆倒计时 / 吃 ---------- */
  private stepFood(dt: number): void {
    if (!this.food) { this.spawnFood(); return; }
    this.food.t += dt;
    if (this.food.type === 'golden' && this.food.t > CFG.goldenLife) {
      this.spawnFood();   // 金豆过期，换普通豆
      return;
    }
    if (dist(this.head, this.food) < CFG.eatDist) {
      const golden = this.food.type === 'golden';
      this.score += golden ? 3 : 1;
      this.segs += golden ? CFG.growPerGolden : CFG.growPerFood;
      this.hunger = Math.min(CFG.hungerMax, this.hunger + (golden ? CFG.hungerPerGolden : CFG.hungerPerFood));
      if (this.burning) this.burning = false;
      this.cb.onEat?.(this.score, this.food.type, this.food.x, this.food.y);
      this.spawnFood();
    }
  }

  private spawnFood(): void {
    const r = this.rand;
    for (let attempt = 0; attempt < 40; attempt++) {
      const x = CFG.foodMargin + r() * (CFG.W - 2 * CFG.foodMargin);
      const y = CFG.playTop + 30 + r() * (CFG.H - CFG.foodMargin - CFG.playTop - 30);
      const p = { x, y };
      const far = dist(p, this.head) > CFG.foodAvoid
        && this.nodes.every(n => dist(p, n) > CFG.foodAvoid * 0.6);
      if (far || attempt >= 30) {
        const type: FoodType = r() < CFG.goldenChance ? 'golden' : 'normal';
        this.food = { x, y, type, t: 0 };
        this.cb.onSpawn?.(this.food);
        return;
      }
    }
  }

  /* ---------- 饥饿烧尾 ---------- */
  private stepHunger(dt: number): void {
    const rate = CFG.hungerRate0 + this.score * CFG.hungerGrowth;
    this.hunger -= rate * dt;
    if (this.hunger > 0) return;
    this.hunger = 0;
    if (!this.burning) {
      this.burning = true;
      this.burnT = 0;
      this.cb.onHungry?.();
    }
    this.burnT += dt;
    if (this.burnT >= CFG.burnInterval) {
      this.burnT -= CFG.burnInterval;
      if (this.segs > 0) {
        const tail = this.nodes[this.nodes.length - 1] || this.head;
        this.segs--;
        this.cb.onBurn?.(tail.x, tail.y);
      }
      if (this.segs <= 0) this.die('burned');
    }
  }

  /* ---------- 自咬：持续重叠才判咬（脸停在身上才死，快速划过不误杀） ---------- */
  private checkBite(dt: number): void {
    const from = Math.min(CFG.neckImmunity, this.nodes.length);
    let hit = false;
    for (let i = from; i < this.nodes.length; i++) {
      if (dist(this.head, this.nodes[i]) < CFG.biteDist) { hit = true; break; }
    }
    if (hit) {
      this.biteT += dt;
      if (this.biteT > CFG.biteTime) this.die('bite');
    } else {
      this.biteT = Math.max(0, this.biteT - dt * 2);
    }
  }

  private die(cause: DeathCause): void {
    if (this.phase !== 'playing') return;
    this.phase = 'dead';
    this.deathCause = cause;
    this.cb.onDeath?.(this.score, rankFor(this.score), cause);
  }
}

/* 浏览器与测试通过全局变量取用（像塑版直接把本文件并入脚本） */
(globalThis as any).__SNAKE = { SnakeGame, CFG, RANKS, rankFor };
