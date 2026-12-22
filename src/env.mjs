/**
 * 极简 .env 加载器（零依赖）。
 * 优先级：系统环境变量 > 项目本地 .env > 产品线共享配置（dify-shared/platform.env） > 代码默认值。
 * 放在 server.mjs 的最早一批 import 中，保证 store/alerts 读取环境变量前已生效。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const KEY_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

function parseEnvFile(file) {
  try {
    const out = {};
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(KEY_RE);
      if (!m) continue;
      let value = m[2];
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      out[m[1]] = value;
    }
    return out;
  } catch { return {}; }
}

function applyEnvFile(file) {
  for (const [k, v] of Object.entries(parseEnvFile(file))) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

/** 从当前目录向上查找产品线共享配置：dify-shared/platform.env 或 dify-platform.env */
export function findSharedEnv(start = process.cwd()) {
  const explicit = String(process.env.DIFY_SHARED_ENV || '').trim();
  if (explicit) return existsSync(explicit) ? explicit : null;
  let dir = resolve(start);
  for (let i = 0; i < 8; i++) {
    for (const rel of ['dify-shared/platform.env', 'dify-platform.env']) {
      const p = join(dir, rel);
      if (existsSync(p)) return p;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

applyEnvFile(join(process.cwd(), '.env'));
const sharedEnv = findSharedEnv(process.cwd());
if (sharedEnv) applyEnvFile(sharedEnv);
