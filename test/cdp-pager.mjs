const port = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
if (!page) throw new Error('no page target');

const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const send = (method, params = {}) => new Promise((r) => {
  const i = ++id;
  pending.set(i, r);
  ws.send(JSON.stringify({ id: i, method, params }));
});
await new Promise((r) => { ws.onopen = r; });

await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: 'http://127.0.0.1:4190/?app=app-ticket-classifier&filter=failed&limit=6' });
await sleep(2800);

const evaluate = async (expression) =>
  (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;

console.log('page1  :', await evaluate(`document.querySelector('.pager-info')?.textContent`));
console.log('rows1  :', await evaluate(`document.querySelectorAll('#runsTable tbody tr:not(.pager-row)').length`));
console.log('prevDis:', await evaluate(`document.querySelector('[data-act="prev"]')?.disabled`));

await evaluate(`document.querySelector('[data-act="next"]').click()`);
await sleep(1500);
console.log('page2  :', await evaluate(`document.querySelector('.pager-info')?.textContent`));
console.log('rows2  :', await evaluate(`document.querySelectorAll('#runsTable tbody tr:not(.pager-row)').length`));
console.log('prevDis:', await evaluate(`document.querySelector('[data-act="prev"]')?.disabled`));
console.log('first  :', await evaluate(`document.querySelector('#runsTable tbody tr td')?.textContent`));

await evaluate(`document.querySelector('[data-act="prev"]').click()`);
await sleep(1200);
console.log('back   :', await evaluate(`document.querySelector('.pager-info')?.textContent`));

ws.close();
