// Corre dentro del reproductor de YouTube/TikTok embebido en la ventana de Stickersito.
// Solo actúa si el reproductor está dentro de la ventana de la extensión.
(() => {
  const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;
  if (window.top === window || location.ancestorOrigins?.[0] !== EXT_ORIGIN) return;
  if (window.__stickersitoAgent) return;
  window.__stickersitoAgent = true;

  const send = (msg) => window.parent.postMessage({ ss: 'agent', ...msg }, EXT_ORIGIN);
  // El video principal: el que se está reproduciendo; si no, el más grande.
  const findVideo = () => {
    let best = null;
    const score = (v) => (v.paused ? 0 : 1e9) + v.clientWidth * v.clientHeight;
    for (const v of document.querySelectorAll('video')) if (!best || score(v) > score(best)) best = v;
    return best;
  };
  const IS_TIKTOK = /(^|\.)tiktok\.com$/.test(location.hostname);

  // TikTok: la página trae el enlace del MP4; lo descargamos entero desde acá.
  async function tiktokFile() {
    let item = null;
    try {
      const raw = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__')?.textContent;
      item = JSON.parse(raw || 'null')?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct;
    } catch { return null; }
    const v = item?.video;
    if (!v) return null;
    const urls = [v.playAddr, v.downloadAddr, ...(v.bitrateInfo || []).flatMap((b) => b.PlayAddr?.UrlList || [])].filter(Boolean);
    for (const url of [...new Set(urls)]) {
      try {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) continue;
        const blob = await res.blob();
        if (blob.size > 2048 && /video|octet/i.test(blob.type)) {
          return { file: blob, title: (item.desc || '').replace(/#\S+/g, '').trim().slice(0, 60) || `TikTok de @${item.author?.uniqueId || ''}`, duration: v.duration };
        }
      } catch { /* probamos el siguiente */ }
    }
    return null;
  }
  const isDirect = (v) => /^https?:/i.test(v?.currentSrc || '') && !/\.m3u8|\.mpd/i.test(v.currentSrc);

  let video = null;
  let stopAt = null;

  // Plan B: en la página normal de YouTube mostramos solo el reproductor.
  if (location.hostname.endsWith('youtube.com') && location.pathname === '/watch') {
    const st = document.createElement('style');
    st.textContent = `
      html, body { overflow: hidden !important; background: #000 !important; }
      #masthead-container, ytd-masthead, #secondary, #below, #comments, #related, tp-yt-app-drawer,
      ytd-mini-guide-renderer, ytd-popup-container, #guide { display: none !important; }
      #movie_player { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; z-index: 2147483647 !important; }
      #movie_player video { width: 100% !important; height: 100% !important; left: 0 !important; top: 0 !important; object-fit: contain !important; }`;
    (document.head || document.documentElement).appendChild(st);
    setTimeout(() => window.dispatchEvent(new Event('resize')), 800);
  }

  // Espera a que aparezca el video y avisa su duración.
  (async function init() {
    if (IS_TIKTOK) {
      const f = await tiktokFile();
      if (f) { send({ type: 'file', ...f }); return; }
      // Si no se pudo descargar, mostramos solo el video para elegir el momento y grabarlo.
      const st = document.createElement('style');
      st.textContent = `html, body { overflow: hidden !important; background: #000 !important; }
        video.__ss-main { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important;
          z-index: 2147483647 !important; background: #000 !important; object-fit: contain !important; }`;
      (document.head || document.documentElement).appendChild(st);
    }
    const t0 = Date.now();
    while (Date.now() - t0 < 25000) {
      video = findVideo();
      if (video && isFinite(video.duration) && video.duration > 0) break;
      // Si YouTube muestra su pantalla de error, avisamos enseguida.
      const err = document.querySelector('.ytp-error:not([style*="none"])');
      if (err?.offsetParent) {
        const code = err.textContent.match(/\d{3}(?:-\d+)?/)?.[0];
        send({ type: 'error', error: code ? `error ${code}` : 'error' });
        return;
      }
      // YouTube no carga el video hasta que se toca play.
      if (!video || video.paused) document.querySelector('.ytp-large-play-button')?.click();
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!video || !isFinite(video.duration)) { send({ type: 'error', error: 'no-video' }); return; }
    if (IS_TIKTOK) { video.classList.add('__ss-main'); video.controls = true; }
    send({ type: 'ready', duration: video.duration, t: video.currentTime, direct: isDirect(video) ? video.currentSrc : null, title: document.title });
    setInterval(() => {
      if (stopAt != null && video.currentTime >= stopAt) { video.pause(); stopAt = null; }
      send({ type: 'state', t: video.currentTime, paused: video.paused });
    }, 120);
  })();

  function seekTo(t) {
    return new Promise((resolve) => {
      const done = () => { video.removeEventListener('seeked', done); resolve(); };
      video.addEventListener('seeked', done);
      setTimeout(done, 4000);
      video.currentTime = t;
    });
  }

  async function playMoment(start, dur) {
    await seekTo(start);
    stopAt = start + dur;
    video.muted = false;
    await video.play().catch(() => {});
  }

  // Graba en tiempo real solo el momento elegido (para videos que no se pueden descargar).
  async function record(start, dur, id) {
    stopAt = null;
    video.pause();
    let stream;
    try {
      stream = video.captureStream();
    } catch {
      throw new Error('Este video está protegido y no se puede usar');
    }
    await seekTo(start);
    video.muted = false;
    await video.play();
    const t1 = Date.now();
    while (!stream.getVideoTracks().length && Date.now() - t1 < 3000) await new Promise((r) => setTimeout(r, 50));
    const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6_000_000, audioBitsPerSecond: 160_000 });
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const stopped = new Promise((r) => (rec.onstop = r));
    const offset = video.currentTime - start;
    rec.start(100);
    await new Promise((resolve) => {
      const tick = setInterval(() => {
        const done = video.currentTime - start;
        send({ type: 'progress', id, frac: Math.min(1, done / dur) });
        if (done >= dur + 0.15 || video.ended || video.paused) { clearInterval(tick); resolve(); }
      }, 100);
    });
    rec.stop();
    await stopped;
    video.pause();
    return { blob: new Blob(chunks, { type: 'video/webm' }), offset: Math.max(0, offset) };
  }

  window.addEventListener('message', async (e) => {
    if (e.origin !== EXT_ORIGIN || e.source !== window.parent || e.data?.ss !== 'cmd' || !video) return;
    const { cmd, id } = e.data;
    try {
      if (cmd === 'play') await playMoment(e.data.start, e.data.dur);
      else if (cmd === 'pause') { stopAt = null; video.pause(); }
      else if (cmd === 'seek') { stopAt = null; video.pause(); await seekTo(e.data.t); }
      else if (cmd === 'record') {
        const r = await record(e.data.start, e.data.dur, id);
        send({ type: 'result', id, ok: true, ...r });
        return;
      }
      send({ type: 'result', id, ok: true });
    } catch (err) {
      send({ type: 'result', id, ok: false, error: String(err?.message || err) });
    }
  });
})();
