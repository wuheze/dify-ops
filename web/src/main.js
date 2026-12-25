import { createApp } from 'vue';
import App from './App.vue';
import './styles/main.css';
import { state, applyTheme } from './state.js';

applyTheme(state.theme);

createApp(App).mount('#app');
