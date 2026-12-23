<script setup>
import { ref, onMounted, onUnmounted, watch } from 'vue';
import * as echarts from 'echarts';

const props = defineProps({ option: Object, height: { type: String, default: '220px' } });
const el = ref(null);
let chart = null;
let ro = null;

const emit = defineEmits(['chart-click']);

function bindClick(c) {
  if (!c) return;
  c.off('click');
  c.on('click', (params) => emit('chart-click', params));
}

function ensure() {
  if (!el.value) return null;
  if (chart && !el.value.querySelector('canvas')) {
    chart.dispose();
    chart = null;
  }
  if (!chart) {
    chart = echarts.init(el.value, 'dark');
    bindClick(chart);
  }
  return chart;
}

onMounted(() => {
  ensure();
  if (props.option) chart?.setOption(props.option, { notMerge: true });
  ro = new ResizeObserver(() => chart?.resize());
  ro.observe(el.value);
});

onUnmounted(() => {
  ro?.disconnect();
  chart?.dispose();
  chart = null;
});

watch(() => props.option, (v) => {
  if (!v) return;
  const c = ensure();
  if (c) {
    c.setOption(v, { notMerge: true });
    c.resize();
  }
}, { deep: true });

defineExpose({ resize: () => chart?.resize() });
</script>

<template>
  <div ref="el" :style="{ height, width: '100%' }" />
</template>
