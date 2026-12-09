// Puente (mundo aislado) en web.whatsapp.com: recibe pedidos de la extensión y se los pasa
// al script que corre dentro de la página (wa-main.js).
(() => {
  if (window.__stickersitoBridge) return;
  window.__stickersitoBridge = true;

  const b64ToBlob = (b64, type) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type });
  };

  function ask(payload, timeoutMs) {
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { removeEventListener('message', onMsg); resolve({ ok: false, error: 'WhatsApp Web no respondió' }); }, timeoutMs);
      function onMsg(e) {
        if (e.source !== window || e.data?.stickersitoWA2 !== 'res' || e.data.id !== id) return;
        clearTimeout(timer);
        removeEventListener('message', onMsg);
        resolve(e.data);
      }
      addEventListener('message', onMsg);
      window.postMessage({ stickersitoWA2: 'req', id, ...payload }, location.origin);
    });
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type !== 'ss-wa') return;
    const payload = { action: msg.action };
    if (msg.action === 'send') {
      payload.webp = b64ToBlob(msg.webpB64, 'image/webp');
      payload.ogg = b64ToBlob(msg.oggB64, 'audio/ogg; codecs=opus');
      payload.info = msg.info;
    }
    ask(payload, msg.action === 'send' ? 90000 : 5000).then(sendResponse);
    return true;
  });
})();
