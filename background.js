import { putMedia, cleanupOld } from './db.js';

const WIN_W = 440;
const WIN_H = 800;

// ---------- Ventana flotante ----------
async function openWindow() {
  const { winId } = await chrome.storage.session.get('winId');
  if (winId != null) {
    try {
      await chrome.windows.update(winId, { focused: true });
      return;
    } catch { /* la ventana ya no existe */ }
  }
  const opts = { url: chrome.runtime.getURL('editor.html'), type: 'popup', width: WIN_W, height: WIN_H };
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (last?.width) {
    opts.left = Math.max(0, last.left + last.width - WIN_W - 24);
    opts.top = Math.max(0, last.top + 70);
  }
  const win = await chrome.windows.create(opts);
  await chrome.storage.session.set({ winId: win.id });
}

chrome.windows.onRemoved.addListener(async (id) => {
  const { winId } = await chrome.storage.session.get('winId');
  if (winId === id) await chrome.storage.session.remove('winId');
});

chrome.action.onClicked.addListener(() => openWindow());

async function deliverMedia(id) {
  await chrome.storage.session.set({ pendingMedia: { id, t: Date.now() } });
  await openWindow();
}

async function deliverLink(url) {
  await chrome.storage.session.set({ pendingLink: { url, t: Date.now() } });
  await openWindow();
}

async function fetchToStore(url, meta = {}) {
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw new Error(`El servidor respondió ${res.status}`);
  const type = res.headers.get('content-type') || '';
  if (type && !/^(video|audio)\//i.test(type) && !/octet-stream/i.test(type)) {
    throw new Error(`El enlace no es un archivo de video (${type.split(';')[0]})`);
  }
  const blob = await res.blob();
  if (blob.size < 2048) throw new Error('El archivo descargado está vacío');
  return putMedia(blob, { name: meta.name || 'video', source: meta.source || url });
}

// ---------- Menú contextual: manda el video (o la página) a la ventana ----------
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'ss-video', title: 'Crear Stickersito con este video', contexts: ['video', 'page'] });
  });
  cleanupOld().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => cleanupOld().catch(() => {}));

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (/^https?:/i.test(info.srcUrl || '')) {
    try {
      await deliverMedia(await fetchToStore(info.srcUrl, { name: tab?.title, source: tab?.url }));
      return;
    } catch { /* se intenta con el enlace de la página */ }
  }
  if (/^https?:/i.test(tab?.url || '')) await deliverLink(tab.url);
});

// ---------- WhatsApp Web ----------
async function findWhatsAppTab() {
  const tabs = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  return tabs.find((t) => t.active) || tabs[0] || null;
}

async function askWhatsApp(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: 'ss-wa', ...msg });
  } catch {
    // La pestaña se abrió antes de instalar la extensión: inyectamos los scripts y reintentamos.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['wa-bridge.js'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['wa-main.js'], world: 'MAIN' });
    return chrome.tabs.sendMessage(tabId, { type: 'ss-wa', ...msg });
  }
}

async function whatsAppStatus() {
  const tab = await findWhatsAppTab();
  if (!tab) return { open: false };
  const r = await askWhatsApp(tab.id, { action: 'status' }).catch(() => null);
  return { open: true, tabId: tab.id, ready: !!r?.ok && r.data.ready, chat: r?.data?.chat || null, chatId: r?.data?.chatId || null };
}

async function whatsAppSend(msg) {
  // La misma pestaña de WhatsApp que mostró el chat en el botón (si sigue siendo WhatsApp).
  let tab = msg.tabId != null ? await chrome.tabs.get(msg.tabId).catch(() => null) : null;
  if (tab && !/^https:\/\/web\.whatsapp\.com\//.test(tab.url || '')) tab = null;
  if (!tab && msg.tabId != null) throw new Error('Se cerró la pestaña de WhatsApp Web. Abrila y tocá Enviar de nuevo.');
  tab ||= await findWhatsAppTab();
  if (!tab) {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    await chrome.tabs.create({ url: 'https://web.whatsapp.com/', ...(win ? { windowId: win.id } : {}) });
    throw new Error('Abrimos WhatsApp Web: elegí el chat y volvé a tocar Enviar');
  }
  const r = await askWhatsApp(tab.id, { action: 'send', webpB64: msg.webpB64, oggB64: msg.oggB64, info: msg.info });
  if (!r?.ok) throw new Error(r?.error || 'No se pudo enviar');
  return r.data;
}

// ---------- TikTok ----------
// El reproductor embebido de TikTok ya no muestra videos y su página no funciona dentro
// de la ventana. Abrimos el enlace en una pestaña de fondo (como si lo abrieras vos),
// descargamos el MP4 desde ahí y cerramos la pestaña.
function waitTabComplete(tabId, ms) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(onUpd); resolve(); };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const timer = setTimeout(done, ms);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete') done(); }).catch(done);
  });
}

// Corre dentro de la página de TikTok.
async function tiktokGrab() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let item = null;
  for (let i = 0; i < 40 && !item; i++) {
    try {
      const raw = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__')?.textContent;
      item = JSON.parse(raw || 'null')?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct || null;
    } catch { item = null; }
    if (!item) await sleep(250);
  }
  if (!item) return { retry: true, error: 'TikTok no mostró el video (puede pedir una verificación)' };
  const v = item.video;
  if (!v) return { error: 'Ese TikTok no es un video (puede ser un carrusel de fotos)' };
  const urls = [...new Set([v.playAddr, v.downloadAddr, ...(v.bitrateInfo || []).flatMap((b) => b.PlayAddr?.UrlList || [])].filter(Boolean))];
  let lastErr = 'sin enlaces de video';
  for (const url of urls) {
    try {
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
      const blob = await res.blob();
      if (blob.size < 2048) { lastErr = 'archivo vacío'; continue; }
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(fr.error);
        fr.readAsDataURL(blob);
      });
      const title = (item.desc || '').replace(/#\S+/g, '').trim().slice(0, 60) || `TikTok de @${item.author?.uniqueId || ''}`;
      return { dataUrl, title };
    } catch (e) { lastErr = String(e?.message || e); }
  }
  return { error: `No se pudo descargar el video (${lastErr})` };
}

async function tiktokToStore(url) {
  let host = '';
  try { const u = new URL(url); if (/^https?:$/.test(u.protocol)) host = u.hostname; } catch { /* inválido */ }
  if (!/(^|\.)tiktok\.com$/i.test(host)) throw new Error('Ese enlace no es de TikTok');
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const tab = await chrome.tabs.create({ url, active: false, ...(win ? { windowId: win.id } : {}) });
  try {
    let out = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      await waitTabComplete(tab.id, 20000);
      const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: tiktokGrab })
        .catch((e) => [{ result: { retry: true, error: String(e?.message || e) } }]);
      out = res?.result || { retry: true, error: 'TikTok no respondió' };
      if (!out.retry) break;
      await new Promise((r) => setTimeout(r, 1500)); // la página pudo recargarse tras su verificación
    }
    if (typeof out?.dataUrl !== 'string' || !/^data:(video\/|application\/octet-stream)/.test(out.dataUrl)) {
      throw new Error(out?.error || 'No se pudo abrir el TikTok');
    }
    const blob = await (await fetch(out.dataUrl)).blob();
    return putMedia(blob, { name: out.title, source: url });
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// ---------- Mensajes ----------
const EXT_PAGE = chrome.runtime.getURL('');
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Solo aceptamos pedidos de las páginas de la propia extensión (no de scripts en páginas web).
  if (sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(EXT_PAGE)) return false;
  (async () => {
    switch (msg?.type) {
      case 'tiktok':
        return { ok: true, id: await tiktokToStore(msg.url) };
      case 'waStatus':
        return whatsAppStatus();
      case 'waSend':
        return { ok: true, ...(await whatsAppSend(msg)) };
      default:
        return { ok: false, error: 'Mensaje desconocido' };
    }
  })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});
