<script setup>
// 预警：机器人配置 + 风险事件列表
import { ref, computed, onMounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtTime, esc, trunc } from '../utils.js';

const data = ref(null);
const loading = ref(false);
const awUrl = ref('');
const awSecret = ref('');
const awMsg = ref('');
const testMsg = ref('');

async function load() {
  loading.value = true;
  try {
    data.value = await api.alerts(state.days, state.alertStatus);
    const c = data.value?.config || {};
    awUrl.value = c.url || '';
  } catch { data.value = null; }
  loading.value = false;
}

watch(() => [state.days, state.alertStatus], load);
onMounted(load);

const kpi = computed(() => {
  const k = data.value?.kpi || {};
  const m = data.value?.monitor || {};
  return [
    { label: '未处理预警', value: fmt(k.open), sub: `高风险 ${fmt(k.highOpen)} 条`, cls: k.open ? 'bad' : 'ok' },
    { label: '近 24h 更新', value: fmt(k.recent24), sub: `共 ${fmt(k.total)} 条`, cls: k.recent24 ? 'warn' : '' },
    { label: '已处理', value: fmt(k.resolved), sub: '再次失败会自动复发' },
    { label: '高频检测', value: m.enabled ? `每 ${m.intervalMin} 分钟` : '已关闭', sub: `上次 ${m.lastCheck ? fmtTime(m.lastCheck) : '尚未检测'}`, cls: m.enabled ? '' : 'warn', small: true },
  ];
});

const configured = computed(() => !!data.value?.config?.configured);
const config = computed(() => data.value?.config || {});

async function saveWebhook() {
  awMsg.value = '保存中…';
  const { ok, data: b } = await api.alertsWebhook({ webhookUrl: awUrl.value.trim(), webhookSecret: awSecret.value });
  awMsg.value = ok ? '已保存，立即生效' : b.error || '保存失败';
  if (ok) setTimeout(load, 500);
}

async function sendTest() {
  testMsg.value = '发送中…';
  const { ok, data: b } = await api.alertsTest();
  testMsg.value = ok ? '已发送，请查看机器人' : b.error || '发送失败';
}

function setStatus(s) { state.alertStatus = s; }
</script>

<template>
  <div>
    <div v-if="loading" class="muted" style="padding:40px;text-align:center">加载中…</div>
    <template v-else>
      <section class="kpis">
        <div v-for="k in kpi" :key="k.label" class="kpi">
          <div class="label">{{ k.label }}</div>
          <div class="value" :class="[k.cls || '', k.small ? 'small-val' : '']">{{ k.value }}</div>
          <div class="sub">{{ k.sub }}</div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h3>告警通道</h3>
          <span class="muted small">{{ config.configured ? config.host : '未配置' }}</span>
        </div>
        <div class="alert-config">
          <div class="webhook-card">
            <div class="webhook-status">
              <span :class="['ws-dot', configured ? 'ok' : 'off']" />
              <b>润工作 / 飞书机器人</b>
              <span class="muted small">
                {{ configured ? `${config.host}${config.signed === false ? ' · 未配置签名' : ''}` : '未配置，预警只在页面展示' }}
              </span>
              <div class="alert-chan-actions">
                <button v-if="configured" class="ghost mini" @click="sendTest">发送测试</button>
                <button class="ghost mini" @click="state.cardPreviewOpen = true">预览卡片</button>
                <span class="muted small">{{ testMsg }}</span>
              </div>
            </div>
            <div class="webhook-form">
              <label>机器人 Webhook 地址
                <input id="awUrl" v-model="awUrl" type="url" placeholder="https://open.rwork.crc.com.cn/open-apis/bot/v2/hook/…" spellcheck="false" />
              </label>
              <label>签名 Secret{{ config.hasSecret ? '（已配置）' : '' }}
                <input id="awSecret" v-model="awSecret" type="password" :placeholder="config.hasSecret ? '留空则不修改' : '机器人开启签名校验时填写'" autocomplete="new-password" />
              </label>
              <button class="btn primary" @click="saveWebhook">保存</button>
              <span class="muted small">{{ awMsg }}</span>
            </div>
            <div class="muted small">只影响当前登录账号；类型按地址自动识别，保存后立即生效</div>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div class="runs-head-left"><h3>风险事件</h3></div>
          <div class="seg small">
            <button v-for="s in ['open', 'resolved', 'all']" :key="s" :class="{ on: state.alertStatus === s }" @click="setStatus(s)">
              {{ s === 'open' ? '未处理' : s === 'resolved' ? '已处理' : '全部' }}
            </button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="err-table">
            <thead><tr><th>级别</th><th>工作流</th><th>事件</th><th>当前 / 基线</th><th>最近</th><th>状态</th></tr></thead>
            <tbody>
              <tr v-if="!(data?.events || []).length">
                <td colspan="6" class="muted" style="text-align:center;padding:24px">当前没有{{ state.alertStatus === 'open' ? '未处理' : '' }}预警</td>
              </tr>
              <tr v-for="e in (data?.events || [])" :key="e.id" class="err-row">
                <td><span :class="['pill', e.level === 'high' ? 'bad' : 'warn']">{{ e.level }}</span></td>
                <td><b>{{ e.appName }}</b></td>
                <td><div class="err-msg"><b>{{ e.title }}</b><div class="muted small">{{ trunc(e.detail, 80) }}</div></div></td>
                <td class="muted small">{{ e.metric?.today ?? '—' }} / {{ e.metric?.baseline ?? '—' }}</td>
                <td class="muted small">{{ fmtTime(e.last_seen) }}</td>
                <td><span :class="['pill', e.status === 'resolved' ? 'ok' : 'bad']">{{ e.status === 'resolved' ? '已处理' : '未处理' }}</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>
