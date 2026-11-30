/* Chrome sync stores a bounded snapshot in small items. Local storage remains
 * authoritative until the user explicitly connects this device. */
function createChromeSync({ key, read, apply, notify, busy, validate }) {
  const META = `${key}.sync.meta`;
  const BACKUP = `${key}.sync.backup`;
  const CLOUD_BACKUP = `${key}.sync.cloud-backup`;
  const PREFIX = 'newtab.sync.v1.';
  const HEAD = `${PREFIX}head`;
  const SIZE = 6000;
  const MAX_PARTS = 12;
  let meta = null;
  let timer = null;
  let chain = Promise.resolve();
  let suppress = false;
  const supported = typeof chrome !== 'undefined' && !!chrome.storage?.sync;
  const local = supported ? chrome.storage.local : null;
  const sync = supported ? chrome.storage.sync : null;
  const enqueue = (fn) => {
    chain = chain.then(fn).catch((error) => {
      console.error('Chrome sync:', error);
      notify(`Sync : ${error.message}`, true);
    });
    return chain;
  };
  async function checksum(text) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  const encode = (data) => {
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    const text = btoa(binary);
    const parts = [];
    for (let i = 0; i < text.length; i += SIZE) parts.push(text.slice(i, i + SIZE));
    if (parts.length > MAX_PARTS) throw new Error('données trop volumineuses pour Chrome ; copie locale conservée.');
    return parts;
  };
  async function remote() {
    const all = await sync.get(null);
    const head = all[HEAD];
    if (!head) return null;
    if (head.format !== 1 || !Number.isInteger(head.count) || head.count < 1 || head.count > MAX_PARTS || typeof head.revision !== 'string' || typeof head.hash !== 'string') throw new Error('sauvegarde Chrome illisible ; copie locale conservée.');
    let encoded = '';
    for (let i = 0; i < head.count; i++) {
      const part = all[`${PREFIX}${i}`];
      if (typeof part !== 'string') throw new Error('sauvegarde Chrome incomplète ; copie locale conservée.');
      encoded += part;
    }
    if (await checksum(encoded) !== head.hash) throw new Error('sauvegarde Chrome incomplète ; copie locale conservée.');
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!data || !Array.isArray(data.sections) || !Array.isArray(data.widgets) || !Array.isArray(data.dashboards) || (validate && !validate(data))) throw new Error('sauvegarde Chrome invalide ou incompatible ; copie locale conservée.');
    return { head, data };
  }
  async function remember(revision, data) {
    meta = { revision, base: JSON.stringify(data) };
    await local.set({ [META]: meta });
  }
  async function publish(data, expected) {
    const before = await remote();
    if ((before?.head.revision || null) !== expected) {
      notify('Sync en conflit : cliquez sur Sync pour choisir une version.', true);
      return;
    }
    const parts = encode(data);
    const revision = crypto.randomUUID();
    const values = { [HEAD]: { format: 1, count: parts.length, revision, parent: expected, hash: await checksum(parts.join('')) } };
    for (let i = 0; i < MAX_PARTS; i++) values[`${PREFIX}${i}`] = parts[i] || '';
    await sync.set(values);
    const after = await remote();
    if (after?.head.revision !== revision) {
      notify('Sync en conflit : copie locale conservée. Cliquez sur Sync.', true);
      return;
    }
    await remember(revision, data);
    notify('Synchronisé avec Chrome.');
    if (JSON.stringify(await read()) !== meta.base) schedule();
  }
  async function reconcile() {
    if (!meta) return;
    const cloud = await remote();
    if (!cloud) {
      notify('Sync indisponible : sauvegarde Chrome absente.', true);
      return;
    }
    const data = await read();
    const current = JSON.stringify(data);
    if (cloud.head.revision === meta.revision) {
      if (current !== meta.base) await publish(data, meta.revision);
      return;
    }
    if (current !== meta.base || cloud.head.parent !== meta.revision) {
      notify('Sync en conflit : cliquez sur Sync pour choisir une version.', true);
      return;
    }
    if (busy()) {
      notify('Sync en attente : terminez votre modification.', true);
      clearTimeout(timer);
      timer = setTimeout(() => enqueue(reconcile), 3000);
      return;
    }
    await local.set({ [BACKUP]: data });
    suppress = true;
    try { await apply(cloud.data); } finally { suppress = false; }
    await remember(cloud.head.revision, await read());
    notify('Données synchronisées depuis Chrome.');
  }
  function schedule() {
    if (!meta || suppress) return;
    clearTimeout(timer);
    timer = setTimeout(() => enqueue(reconcile), 1200);
  }
  async function choose() {
    if (!supported) { notify('Sync Chrome indisponible.', true); return; }
    await enqueue(async () => {
      const cloud = await remote();
      const data = await read();
      if (!cloud) {
        if (!confirm('Activer la synchronisation Chrome en envoyant les données de cet appareil ?')) return;
        await local.set({ [BACKUP]: data });
        await publish(data, null);
        return;
      }
      const useCloud = confirm('Une sauvegarde Chrome existe.\n\nOK : utiliser les données Chrome sur cet appareil.\nAnnuler : voir les autres choix.\n\nUne copie locale sera conservée.');
      if (useCloud) {
        if (!confirm('Remplacer les données affichées ici par celles de Chrome ? Une copie locale sera conservée.')) return;
        if ((await remote())?.head.revision !== cloud.head.revision) throw new Error('la version Chrome a changé ; recommencez.');
        await local.set({ [BACKUP]: data });
        suppress = true;
        try { await apply(cloud.data); } finally { suppress = false; }
        await remember(cloud.head.revision, await read());
        notify('Données synchronisées depuis Chrome.');
      } else if (confirm('Envoyer les données de cet appareil à Chrome ? Cela remplacera la version synchronisée sur les autres appareils.')) {
        await local.set({ [BACKUP]: data, [CLOUD_BACKUP]: cloud.data });
        await publish(data, cloud.head.revision);
      }
    });
  }
  async function start() {
    if (!supported) return;
    meta = (await local.get(META))[META] || null;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'sync' && Object.keys(changes).some((k) => k.startsWith(PREFIX))) schedule();
    });
    if (meta) schedule();
  }
  return { start, schedule, choose };
}
