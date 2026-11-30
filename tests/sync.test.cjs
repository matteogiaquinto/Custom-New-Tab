const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { webcrypto } = require('node:crypto');
const source = fs.readFileSync('custom-new-tab/sync.js', 'utf8');
const copy = value => structuredClone(value);
const pause = () => new Promise(resolve => setTimeout(resolve, 1500));
function network() {
  const cloud = {};
  const listeners = [];
  const area = (store, shared = false) => ({
    async get(key) { if (key === null) return copy(store); return { [key]: copy(store[key]) }; },
    async set(values) {
      Object.assign(store, copy(values));
      if (shared) for (const listener of listeners) listener(Object.fromEntries(Object.keys(values).map(k => [k, {}])), 'sync');
    },
  });
  function device(initial) {
    const saved = { data: copy(initial) };
    const messages = [];
    let answers = [];
    const local = area(saved);
    const context = { chrome: { storage: { local, sync: area(cloud, true), onChanged: { addListener: fn => listeners.push(fn) } } },
      TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, btoa: s => Buffer.from(s, 'binary').toString('base64'), atob: s => Buffer.from(s, 'base64').toString('binary'),
      setTimeout, clearTimeout, console, confirm: () => answers.shift() };
    vm.createContext(context);
    vm.runInContext(source + '\nthis.factory = createChromeSync;', context);
    const api = context.factory({ key: 'data', read: async () => copy(saved.data), apply: async d => { saved.data = copy(d); }, notify: (m, a) => messages.push({m,a}), busy: () => false });
    return { api, saved, messages, answer: (...a) => { answers = a; } };
  }
  return { device, cloud };
}
const data = () => ({version: 7, dashboards: [], widgets: [], sections: [{id:'s', links: [{id:'1', url:'https://example.com', title:'é'}]}]});
test('connects two devices and propagates a later edit', async () => {
  const n = network(), a = n.device(data()), b = n.device(data());
  await a.api.start(); a.answer(true); await a.api.choose();
  await b.api.start(); b.answer(true, true); await b.api.choose();
  a.saved.data.sections[0].links.push({ id:'2', url:'https://example.org' });
  a.api.schedule(); await pause(); await pause();
  assert.equal(b.saved.data.sections[0].links.length, 2);
});
test('preserves divergent local changes and reports conflict', async () => {
  const n = network(), a = n.device(data()), b = n.device(data());
  await a.api.start(); a.answer(true); await a.api.choose();
  await b.api.start(); b.answer(true, true); await b.api.choose();
  b.saved.data.sections[0].links.push({id:'b',url:'https://b.example'});
  a.saved.data.sections[0].links.push({id:'a',url:'https://a.example'});
  a.api.schedule(); await pause(); await pause();
  assert.equal(b.saved.data.sections[0].links[1].id, 'b');
  assert.ok(b.messages.some(x => x.a && x.m.includes('conflit')));
});
test('existing backup fits per-item Chrome limits', async () => {
  const path = 'sauvegarde-locale-2026-11-27/donnees-extension.json';
  if (!fs.existsSync(path)) return;
  const n = network(), a = n.device(JSON.parse(fs.readFileSync(path, 'utf8')));
  await a.api.start(); a.answer(true); await a.api.choose();
  assert.ok(n.cloud['newtab.sync.v1.head']);
  for (const [key,value] of Object.entries(n.cloud)) assert.ok(Buffer.byteLength(key + JSON.stringify(value)) <= 8192);
  assert.equal(a.saved.data.sections.reduce((n,s)=>n+s.links.length,0), 80);
});
