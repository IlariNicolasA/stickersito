// Corre dentro de web.whatsapp.com (mundo MAIN) y usa los módulos internos de WhatsApp Web
// para subir el audio y enviar el sticker con sonido al chat abierto.
// Integración adaptada de whatsapp-audio-stickers (MIT), ver THIRD_PARTY_NOTICES.txt.
// Ojo: depende del código interno de WhatsApp Web y puede romperse con sus actualizaciones.
(() => {
  // Versionado: si la extensión se actualiza con WhatsApp Web abierto, la copia nueva
  // reemplaza a la anterior (y usa otra clave de mensajes) para no enviar dos veces.
  const VERSION = 3;
  const KEY = 'stickersitoWA2';
  const prev = window.__stickersitoWAState;
  if (prev?.version >= VERSION) return;
  if (prev?.listener) window.removeEventListener('message', prev.listener);

  const SOUND_PROPS = ['sound_stickers_consumption_enabled', 'sound_stickers_creation_enabled', 'sound_stickers_audio_playing_enabled'];

  const hasLoader = () => typeof window.require === 'function';
  function ns(name) {
    if (typeof window.importNamespace === 'function') {
      try { const m = window.importNamespace(name); if (m) return m; } catch { /* probar require */ }
    }
    return window.require(name);
  }
  function def(name) {
    const m = ns(name);
    return m && m.default !== undefined ? m.default : m;
  }

  function isReady() {
    try { return hasLoader() && !!ns('WAWebChatCollection')?.ChatCollection; } catch { return false; }
  }

  const activeChat = () => ns('WAWebChatCollection').ChatCollection.getActive() || null;
  const chatId = (c) => String(c?.id?._serialized || c?.id || '');
  const chatName = (c) => String(c?.formattedTitle || c?.name || c?.contact?.name || '').slice(0, 60) || 'el chat abierto';

  // Activa localmente los stickers con sonido aunque la cuenta todavía no los tenga habilitados.
  function forceSoundStickers() {
    try {
      const AB = ns('WAWebABProps');
      const orig = AB.getABPropConfigValue;
      if (!orig.__stickersito) {
        const patched = function (name) {
          if (SOUND_PROPS.includes(name)) return true;
          return orig.apply(this, arguments);
        };
        patched.__stickersito = true;
        AB.getABPropConfigValue = patched;
      }
    } catch { /* se intenta con el módulo de gating */ }
    try {
      const G = ns('WAWebSoundStickerGating');
      const ok = () => { try { return G.isSoundStickerCreationEnabled() === true && G.isSoundStickerConsumptionEnabled() === true; } catch { return false; } };
      if (!ok()) {
        G.isSoundStickerConsumptionEnabled = () => true;
        G.isSoundStickerCreationEnabled = () => true;
        G.isSoundStickerPlaybackEnabled = () => true;
      }
      return ok();
    } catch {
      return false;
    }
  }

  function toB64(v) {
    if (v == null || typeof v === 'string') return v;
    const bytes = v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer || v);
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  }

  const noopQpl = new Proxy({}, { get: () => () => undefined });

  async function uploadAudio(ogg, seconds, soundSha, chat) {
    const MT = ns('WAWebMmsMediaTypes').MEDIA_TYPES;
    let uploadOrigin = 1;
    try { uploadOrigin = def('WAWebMediaGetUploadOriginForChat')(chat); } catch { /* valor por defecto */ }
    const params = {
      blob: ogg, type: MT.AUDIO, signal: new AbortController().signal, uploadQpl: noopQpl,
      uploadOrigin, fileOrigin: undefined, userUploadAttemptCount: 0, forwardedFromWeb: false, isViewOnce: false, isHdPhoto: false,
    };
    let res;
    try {
      res = await def('WAWebUploadManagerMainThread').encryptAndUpload(params, def('WAWebCreateMediaUploadMetrics')(params));
    } catch {
      res = await def('WAWebUploadManager').encryptAndUpload(params);
    }
    const stickerAudio = {
      deprecatedMms3Url: res.url || undefined,
      directPath: res.directPath,
      mediaKey: toB64(res.mediaKey),
      mediaKeyTimestamp: res.mediaKeyTimestamp,
      filehash: soundSha,
      encFilehash: toB64(res.encFilehash),
      size: ogg.size,
      mimetype: 'audio/ogg; codecs=opus',
      duration: seconds,
    };
    let complete = null;
    try { complete = ns('WAWebSoundStickerUtils').isCompleteStickerAudio(stickerAudio); } catch (e) { complete = e.message; }
    if (complete !== true) throw new Error('WhatsApp no aceptó el audio subido');
    return stickerAudio;
  }

  async function sendSticker(chat, webp, side, stickerAudio) {
    const opaque = await def('WAWebMediaOpaqueData').createFromData(webp, 'image/webp');
    const MediaPrep = def('WAWebMediaPrep');
    const data = {
      type: 'sticker', mediaBlob: opaque, mimetype: 'image/webp', size: webp.size,
      fullWidth: side, fullHeight: side, isAnimated: true, emojis: ['🔊'],
    };
    const prep = new MediaPrep('sticker', Promise.resolve(data));
    const res = await prep.sendToChat({ chat, options: { stickerAudio } });
    if (!res || res.messageSendResult !== ns('WAWebSendMsgResultAction').SendMsgResult.OK) {
      throw new Error(`WhatsApp no pudo enviar el sticker (${res?.messageSendResult})`);
    }
    return res.msg;
  }

  async function waitForAck(msg, timeoutMs = 30000) {
    const ACK = ns('WAWebAck').ACK;
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (msg.ack >= ACK.SENT) return true;
      if (msg.ack < 0) throw new Error('El mensaje quedó con error');
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }

  async function handle(req) {
    if (req.action === 'status') {
      if (!isReady()) return { ready: false };
      const c = activeChat();
      return { ready: true, chat: c ? chatName(c) : null, chatId: c ? chatId(c) : null };
    }
    if (req.action === 'send') {
      if (!isReady()) throw new Error('WhatsApp Web todavía está cargando');
      const chat = activeChat();
      if (!chat) throw new Error('Abrí en WhatsApp Web el chat al que querés mandarlo');
      // Solo enviamos al chat que se mostraba en el botón: si cambiaste de chat, se frena.
      // Si el ID no llegó (p. ej. quedó una parte vieja de la extensión cargada), se compara el nombre.
      const { chatId: wantId, chatName: wantName } = req.info || {};
      if (!wantId && !wantName) throw new Error('No se pudo identificar el chat. Recargá la extensión y WhatsApp Web.');
      const same = wantId && chatId(chat) ? chatId(chat) === wantId : chatName(chat) === wantName;
      if (!same) {
        throw new Error(`Cambiaste de chat en WhatsApp Web (ahora: ${chatName(chat)}). Revisá y tocá Enviar de nuevo.`);
      }
      const seconds = Number(req.info.seconds);
      const side = Number(req.info.side);
      if (!(req.webp instanceof Blob) || !(req.ogg instanceof Blob) || !(seconds > 0 && seconds <= 15) || !(side > 0 && side <= 512)) {
        throw new Error('Sticker inválido');
      }
      forceSoundStickers();
      const stickerAudio = await uploadAudio(req.ogg, seconds, req.info.soundSha, chat);
      const msg = await sendSticker(chat, req.webp, side, stickerAudio);
      const confirmed = await waitForAck(msg);
      return { chat: chatName(chat), confirmed };
    }
    throw new Error('Acción desconocida');
  }

  const listener = async (e) => {
    const d = e.data;
    if (e.source !== window || !d || d[KEY] !== 'req') return;
    let reply;
    try {
      reply = { ok: true, data: await handle(d) };
    } catch (err) {
      reply = { ok: false, error: String(err?.message || err) };
    }
    window.postMessage({ [KEY]: 'res', id: d.id, ...reply }, location.origin);
  };
  window.addEventListener('message', listener);
  window.__stickersitoWAState = { version: VERSION, listener };
})();
