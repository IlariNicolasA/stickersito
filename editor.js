import { getMedia } from './db.js';
import { encodeStickerAudio, encodeStickerWebp, sha256b64, stickerMeta } from './encoder.js';

// =====================================================================
// Utilidades
// =====================================================================
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const IN_EXT = typeof chrome !== 'undefined' && !!chrome.runtime?.id;
const MIN_DUR = 0.5;
const MAX_DUR = 10;
const SIZE = 512;

const fmt = (t) => {
  t = Math.max(0, Math.round((t || 0) * 10) / 10);
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(1).padStart(4, '0')}`;
};
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

function toast(msg, kind = '', ms = 3800) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, ms);
}

function showLoading(msg, withBar = false) {
  $('#loading').classList.remove('hidden');
  $('#loadingMsg').textContent = msg;
  $('#loadingBar').classList.toggle('hidden', !withBar);
  $('#loadingBar i').style.width = '0%';
}
function setLoadingProgress(frac, msg) {
  if (msg) $('#loadingMsg').textContent = msg;
  $('#loadingBar i').style.width = frac == null ? '100%' : `${Math.round(frac * 100)}%`;
}
const hideLoading = () => $('#loading').classList.add('hidden');

function seekTo(v, t) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; v.removeEventListener('seeked', finish); resolve(); };
    v.addEventListener('seeked', finish);
    setTimeout(finish, 2500);
    v.currentTime = t;
  });
}

// =====================================================================
// Estado
// =====================================================================
const state = {
  ready: false,
  name: '',
  videoUrl: '',
  vDur: 0,
  videoAudio: null,
  videoPeaks: null,
  customAudio: null,
  customPeaks: null,
  customName: '',
  duration: 3,
  vStart: 0,
  cStart: 0,
  volume: 1,
  zoom: 1,
  panX: 0,
  panY: 0,
  thumbs: [],
  thumbN: 0,
};

// El sonido que suena: el personalizado si hay uno, si no el del video.
const activeBuf = () => state.customAudio || state.videoAudio;
const aStart = () => (state.customAudio ? state.cStart : state.vStart);
const maxDur = () => Math.max(MIN_DUR, Math.min(MAX_DUR, state.vDur || MAX_DUR));
const totalOf = (kind) => (kind === 'video' ? state.vDur : state.customAudio?.duration || 0);
const maxStart = (kind, d = state.duration) => Math.max(0, totalOf(kind) - d);

function normalize() {
  state.duration = clamp(state.duration, MIN_DUR, maxDur());
  state.vStart = clamp(state.vStart, 0, maxStart('video'));
  state.cStart = clamp(state.cStart, 0, maxStart('audio'));
}

// =====================================================================
// Video y audio
// =====================================================================
const video = document.createElement('video');
video.muted = true;
video.playsInline = true;
video.preload = 'auto';
video.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
document.body.appendChild(video);

let actx = null;
const ctx = () => (actx ||= new AudioContext());

async function decodeAudio(blob) {
  if (blob.size > 400 * 1048576) throw new Error('Archivo demasiado grande');
  return ctx().decodeAudioData(await blob.arrayBuffer());
}

function isSilent(buf) {
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i += 37) if (Math.abs(d[i]) > 0.002) return false;
  }
  return true;
}

function computePeaks(buf) {
  const pps = 200;
  const n = Math.ceil(buf.duration * pps);
  const data = new Float32Array(n);
  const spb = buf.sampleRate / pps;
  for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) {
    const d = buf.getChannelData(c);
    for (let b = 0; b < n; b++) {
      const e = Math.min(d.length, Math.floor((b + 1) * spb));
      let m = 0;
      for (let i = Math.floor(b * spb); i < e; i += 2) { const v = Math.abs(d[i]); if (v > m) m = v; }
      if (m > data[b]) data[b] = m;
    }
  }
  let max = 0.01;
  for (let i = 0; i < n; i++) if (data[i] > max) max = data[i];
  return { data, pps, max };
}

function fixInfiniteDuration() {
  // Los WebM grabados en el navegador no traen duración: forzamos a que la calcule.
  return new Promise((resolve) => {
    const done = () => { video.removeEventListener('durationchange', check); video.currentTime = 0; resolve(); };
    const check = () => { if (isFinite(video.duration) && video.duration > 0) done(); };
    video.addEventListener('durationchange', check);
    video.currentTime = 1e101;
    setTimeout(done, 4000);
  });
}

async function loadVideoBlob(blob, name = 'video', opts = null) {
  stopPreview();
  showLoading('Preparando el video…');
  const url = URL.createObjectURL(blob);
  try {
    video.src = url;
    await new Promise((res, rej) => {
      video.onloadedmetadata = res;
      video.onerror = () => rej(new Error('No se pudo leer el video (formato no soportado)'));
    });
    if (!isFinite(video.duration) || !video.duration) await fixInfiniteDuration();
    if (!video.videoWidth) throw new Error('El archivo no tiene imagen de video');

    showLoading('Analizando el sonido…');
    let buf = null;
    try { buf = await decodeAudio(blob); } catch { buf = null; }
    if (buf && isSilent(buf)) buf = null;

    let dur = video.duration;
    if (!isFinite(dur) || !dur) dur = buf?.duration || 0;
    if (!dur) throw new Error('No se pudo determinar la duración del video');

    if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
    Object.assign(state, {
      videoUrl: url, name, vDur: dur, videoAudio: buf, videoPeaks: buf ? computePeaks(buf) : null,
      customAudio: null, customPeaks: null, customName: '',
      vStart: opts?.start || 0, cStart: 0, zoom: 1, panX: 0, panY: 0, ready: true,
    });
    if (opts?.duration) state.duration = opts.duration;
    normalize();

    $('#welcome').classList.add('hidden');
    $('#linkView').classList.add('hidden');
    $('#editor').classList.remove('hidden');
    $('#btnNew').classList.remove('hidden');
    lanes.forEach((l) => l.initialView());
    syncUI();
    requestSeek(state.vStart);
    hideLoading();
    startThumbs(url);
    if (!buf) toast('Este video no tiene sonido. Tocá “Agregar sonido”.', '', 5000);
    else startPreview();
    return true;
  } catch (e) {
    URL.revokeObjectURL(url);
    hideLoading();
    toast(e.message, 'error');
    return false;
  }
}

let thumbJob = 0;
async function startThumbs(url) {
  const job = ++thumbJob;
  const tv = document.createElement('video');
  tv.muted = true;
  tv.preload = 'auto';
  tv.src = url;
  await new Promise((r) => { tv.onloadeddata = r; tv.onerror = r; setTimeout(r, 4000); });
  const N = clamp(Math.round(state.vDur * 1.5), 10, 60);
  const h = 64;
  const w = Math.max(16, Math.round((h * video.videoWidth) / video.videoHeight));
  state.thumbN = N;
  state.thumbs = new Array(N);
  const order = [];
  for (let step = 8; step >= 1; step /= 2) {
    for (let i = 0; i < N; i += step) if (!order.includes(i)) order.push(i);
  }
  for (const i of order) {
    if (job !== thumbJob) return;
    await seekTo(tv, ((i + 0.5) / N) * state.vDur);
    if (job !== thumbJob) return;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(tv, 0, 0, w, h);
    state.thumbs[i] = c;
    scheduleRender();
  }
  tv.removeAttribute('src');
  tv.load();
}

function thumbAt(t) {
  const N = state.thumbN;
  if (!N) return null;
  const i = clamp(Math.floor((t / state.vDur) * N), 0, N - 1);
  for (let d = 0; d < N; d++) {
    if (state.thumbs[i - d]) return state.thumbs[i - d];
    if (state.thumbs[i + d]) return state.thumbs[i + d];
  }
  return null;
}

// =====================================================================
// Segmento de audio (recorte + volumen + micro fades para evitar clics)
// =====================================================================
let segCache = { key: '', buf: null };
function getSegment() {
  const src = activeBuf();
  if (!src) return null;
  const key = [!!state.customAudio, aStart(), state.duration, state.volume, src.length].join('|');
  if (segCache.key === key) return segCache.buf;
  const sr = src.sampleRate;
  const n = Math.max(1, Math.round(state.duration * sr));
  const chs = Math.min(2, src.numberOfChannels);
  const out = new AudioBuffer({ length: n, numberOfChannels: chs, sampleRate: sr });
  const s0 = Math.round(aStart() * sr);
  const fi = 0.01 * sr, fo = 0.06 * sr;
  for (let c = 0; c < chs; c++) {
    const d = src.getChannelData(c);
    const o = out.getChannelData(c);
    for (let i = 0; i < n; i++) {
      let g = state.volume;
      if (i < fi) g *= i / fi;
      if (i > n - fo) g *= (n - i) / fo;
      o[i] = clamp((d[s0 + i] || 0) * g, -1, 1);
    }
  }
  segCache = { key, buf: out };
  return out;
}

// =====================================================================
// Vista previa del sticker (cuadrado, fondo desenfocado si sobra lugar)
// =====================================================================
const stage = $('#stage');
const sg = stage.getContext('2d');

function frameGeometry(W, H) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const sc = Math.max(W / vw, H / vh) * state.zoom;
  const dw = vw * sc, dh = vh * sc;
  const mx = (dw - W) / 2, my = (dh - H) / 2;
  return { dw, dh, mx, my, x: (W - dw) / 2 + state.panX * mx, y: (H - dh) / 2 + state.panY * my };
}

function drawFrame(g, W, H) {
  if (!video.videoWidth || video.readyState < 2) return;
  const { dw, dh, x, y } = frameGeometry(W, H);
  g.drawImage(video, x, y, dw, dh);
}

stage.addEventListener('pointerdown', (e) => {
  if (!state.ready) return;
  stage.setPointerCapture(e.pointerId);
  stage.classList.add('grabbing');
  const k = stage.width / stage.getBoundingClientRect().width;
  let lx = e.clientX, ly = e.clientY, moved = false;
  const move = (ev) => {
    const { mx, my } = frameGeometry(stage.width, stage.height);
    if (Math.abs(ev.clientX - e.clientX) + Math.abs(ev.clientY - e.clientY) > 4) moved = true;
    if (mx > 0) state.panX = clamp(state.panX + ((ev.clientX - lx) * k) / mx, -1, 1);
    if (my > 0) state.panY = clamp(state.panY + ((ev.clientY - ly) * k) / my, -1, 1);
    lx = ev.clientX; ly = ev.clientY;
  };
  const up = () => {
    stage.classList.remove('grabbing');
    stage.removeEventListener('pointermove', move);
    stage.removeEventListener('pointerup', up);
    if (!moved) togglePreview();
  };
  stage.addEventListener('pointermove', move);
  stage.addEventListener('pointerup', up);
});
stage.addEventListener('wheel', (e) => {
  if (!state.ready) return;
  e.preventDefault();
  state.zoom = clamp(state.zoom * Math.exp(-e.deltaY * 0.0015), 1, 4);
}, { passive: false });

// =====================================================================
// Reproducción
// =====================================================================
let pv = null;
const isPlaying = () => !!pv;

async function startPreview() {
  if (!state.ready) return;
  stopPreview(false);
  const token = { src: null, t0: 0, starting: true };
  pv = token;
  setPlayingUI(true);
  const c = ctx();
  // Sin un clic previo Chrome deja el audio suspendido: no esperamos para siempre.
  if (c.state !== 'running') await Promise.race([c.resume(), new Promise((r) => setTimeout(r, 300))]);
  if (c.state !== 'running') { if (pv === token) stopPreview(); return; }
  await seekTo(video, state.vStart);
  if (pv !== token) return;
  await video.play().catch(() => {});
  if (pv !== token) { video.pause(); return; }
  const seg = getSegment();
  if (seg) {
    token.src = c.createBufferSource();
    token.src.buffer = seg;
    token.src.connect(c.destination);
  }
  token.t0 = c.currentTime;
  token.src?.start(token.t0);
  token.starting = false;
}

function stopPreview(updateUi = true) {
  if (!pv) return;
  try { pv.src?.stop(); } catch { /* ya detenido */ }
  pv = null;
  video.pause();
  if (updateUi) {
    setPlayingUI(false);
    lanes.forEach((l) => l.setPlayhead(null));
    $('#stageProg').style.width = '0%';
    requestSeek(state.vStart);
  }
}

const togglePreview = () => (isPlaying() ? stopPreview() : startPreview());

function setPlayingUI(on) {
  $('#icoPlay').classList.toggle('hidden', on);
  $('#icoPause').classList.toggle('hidden', !on);
  $('#bigPlay').classList.toggle('show', !on);
}

let seekPending = null;
function requestSeek(t) {
  if (pv) return;
  seekPending = t;
  if (!video.seeking) flushSeek();
}
function flushSeek() {
  if (seekPending == null) return;
  const t = seekPending;
  seekPending = null;
  video.currentTime = t + 0.001;
}
video.addEventListener('seeked', flushSeek);

function frameLoop() {
  requestAnimationFrame(frameLoop);
  if (!state.ready) return;
  if (pv && !pv.starting) {
    const el = ctx().currentTime - pv.t0;
    if (el >= state.duration) startPreview();
    else {
      $('#stageProg').style.width = `${(el / state.duration) * 100}%`;
      laneVideo.setPlayhead(state.vStart + el);
      laneAudio.setPlayhead(state.customAudio ? state.cStart + el : null);
    }
  }
  drawFrame(sg, stage.width, stage.height);
}
requestAnimationFrame(frameLoop);

// =====================================================================
// Línea de tiempo
// =====================================================================
class Lane {
  constructor(el, kind) {
    this.el = el;
    this.kind = kind;
    this.canvas = el.querySelector('canvas');
    this.g = this.canvas.getContext('2d');
    this.win = el.querySelector('.win');
    this.playhead = el.querySelector('.playhead');
    this.view = { start: 0, span: 1 };
    this.bindPointer();
    this.bindWheel();
  }

  get total() { return totalOf(this.kind) || 1; }
  get start() { return this.kind === 'video' ? state.vStart : state.cStart; }
  get w() { return this.el.clientWidth || 1; }
  get h() { return this.el.clientHeight || 1; }
  x(t) { return ((t - this.view.start) / this.view.span) * this.w; }
  t(x) { return this.view.start + (x / this.w) * this.view.span; }

  clampView() {
    const tot = this.total;
    this.view.span = clamp(this.view.span, Math.min(tot, 1), tot);
    this.view.start = clamp(this.view.start, 0, tot - this.view.span);
  }
  initialView() {
    // Videos largos: arrancamos con zoom para que el recuadro sea cómodo de agarrar.
    const span = Math.min(this.total, Math.max(state.duration * 5, 15));
    this.view = { start: this.start + state.duration / 2 - span / 2, span };
    this.clampView();
  }
  ensureVisible() {
    const s = this.start, e = s + state.duration, v = this.view;
    if (s < v.start) v.start = s - v.span * 0.1;
    else if (e > v.start + v.span) v.start = e - v.span * 0.9;
    this.clampView();
  }

  setPlayhead(t) {
    this.playhead.classList.toggle('show', t != null);
    if (t != null) this.playhead.style.left = `${this.x(t) - 1}px`;
  }

  render() {
    const dpr = devicePixelRatio || 1;
    const W = this.w, H = this.h;
    if (this.canvas.width !== Math.round(W * dpr) || this.canvas.height !== Math.round(H * dpr)) {
      this.canvas.width = Math.round(W * dpr);
      this.canvas.height = Math.round(H * dpr);
    }
    const g = this.g;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (!state.ready || (this.kind === 'audio' && !state.customAudio)) return;
    this.clampView();

    if (this.kind === 'video') {
      this.drawFilmstrip(g, W, H);
      // Onda del sonido del video en la franja inferior (si es el que suena)
      if (state.videoPeaks && !state.customAudio) this.drawWave(g, state.videoPeaks, H - 16, 14, '#ffffff', W);
    } else {
      this.drawWave(g, state.customPeaks, H / 2, H / 2 - 6, '#22d3ee', W);
    }

    const x0 = this.x(this.start), x1 = this.x(this.start + state.duration);
    this.win.style.left = `${x0}px`;
    this.win.style.width = `${Math.max(8, x1 - x0)}px`;
  }

  drawFilmstrip(g, W, H) {
    const aspect = video.videoWidth / video.videoHeight || 16 / 9;
    const tw = H * aspect;
    const tt = (tw / W) * this.view.span;
    for (let k = Math.floor(this.view.start / tt); ; k++) {
      const t = k * tt;
      const x = this.x(t);
      if (x > W || t > state.vDur) break;
      const img = thumbAt(t + tt / 2);
      if (img) g.drawImage(img, x, 0, tw + 0.5, H);
      else { g.fillStyle = k % 2 ? '#1a1f2e' : '#171b28'; g.fillRect(x, 0, tw + 0.5, H); }
    }
  }

  drawWave(g, peaks, mid, amp, color, W) {
    if (!peaks) return;
    if (this.kind === 'video') {
      g.fillStyle = '#0b0d13aa';
      g.fillRect(0, mid - amp - 2, W, amp * 2 + 4);
    }
    g.fillStyle = color;
    g.globalAlpha = 0.85;
    for (let px = 0; px < W; px += 2) {
      const t0 = this.t(px), t1 = this.t(px + 2);
      if (t0 > this.total) break;
      const b0 = Math.max(0, Math.floor(t0 * peaks.pps));
      const b1 = Math.min(peaks.data.length, Math.max(b0 + 1, Math.ceil(t1 * peaks.pps)));
      let m = 0;
      for (let b = b0; b < b1; b++) if (peaks.data[b] > m) m = peaks.data[b];
      const hgt = Math.max(0.8, (m / peaks.max) * amp);
      g.fillRect(px, mid - hgt, 1.4, hgt * 2);
    }
    g.globalAlpha = 1;
  }

  bindPointer() {
    this.el.addEventListener('pointerdown', (e) => {
      if (!state.ready || e.button !== 0) return;
      e.preventDefault();
      stopPreview();
      const rect = this.el.getBoundingClientRect();
      let mode = 'move';
      if (e.target.classList.contains('h')) mode = e.target.classList.contains('l') ? 'left' : 'right';
      else if (!e.target.closest('.win')) {
        // Clic fuera del recuadro: lo centramos ahí y se puede seguir arrastrando.
        applyDrag('move', this.kind, snapshot(), this.t(e.clientX - rect.left) - this.start - state.duration / 2);
        renderAll();
      }
      const s0 = snapshot();
      const t0 = this.t(e.clientX - rect.left);
      let lastX = e.clientX - rect.left;
      let alive = true;
      this.el.setPointerCapture(e.pointerId);
      this.win.classList.add('dragging');

      const apply = () => {
        applyDrag(mode, this.kind, s0, this.t(lastX) - t0);
        if (this.kind === 'video') requestSeek(state.vStart);
        renderAll();
      };
      const edgeScroll = () => {
        if (!alive) return;
        const edge = 24;
        let d = 0;
        if (lastX < edge) d = -(edge - lastX) / edge;
        else if (lastX > this.w - edge) d = (lastX - (this.w - edge)) / edge;
        if (d) { this.view.start += d * this.view.span * 0.02; this.clampView(); apply(); }
        requestAnimationFrame(edgeScroll);
      };
      requestAnimationFrame(edgeScroll);

      const move = (ev) => { lastX = clamp(ev.clientX - rect.left, -30, this.w + 30); apply(); };
      const up = () => {
        alive = false;
        this.win.classList.remove('dragging');
        this.el.removeEventListener('pointermove', move);
        this.el.removeEventListener('pointerup', up);
        this.el.removeEventListener('pointercancel', up);
        syncUI();
        startPreview();
      };
      this.el.addEventListener('pointermove', move);
      this.el.addEventListener('pointerup', up);
      this.el.addEventListener('pointercancel', up);
    });
  }

  bindWheel() {
    this.el.addEventListener('wheel', (e) => {
      if (!state.ready) return;
      e.preventDefault();
      const x = e.clientX - this.el.getBoundingClientRect().left;
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        this.view.start += ((e.deltaX || e.deltaY) / this.w) * this.view.span;
      } else {
        const t = this.t(x);
        this.view.span *= Math.exp(e.deltaY * 0.0015);
        this.clampView();
        this.view.start = t - (x / this.w) * this.view.span;
      }
      this.clampView();
      this.render();
    }, { passive: false });
  }
}

const snapshot = () => ({ v: state.vStart, c: state.cStart, d: state.duration });

function applyDrag(mode, kind, s0, dt) {
  const isV = kind === 'video';
  const own0 = isV ? s0.v : s0.c;
  const setOwn = (v) => { if (isV) state.vStart = v; else state.cStart = v; };
  if (mode === 'move') {
    setOwn(own0 + clamp(dt, -own0, maxStart(kind, s0.d) - own0));
  } else if (mode === 'right') {
    state.duration = clamp(s0.d + dt, MIN_DUR, Math.min(maxDur(), state.vDur - s0.v));
  } else {
    const d = clamp(dt, Math.max(-own0, s0.d - maxDur()), s0.d - MIN_DUR);
    setOwn(own0 + d);
    state.duration = s0.d - d;
  }
  normalize();
}

const laneVideo = new Lane($('#laneVideo'), 'video');
const laneAudio = new Lane($('#laneAudio'), 'audio');
const lanes = [laneVideo, laneAudio];

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderAll(); });
}
function renderAll() {
  lanes.forEach((l) => l.render());
  $('#rangeLabel').textContent = `${fmt(state.vStart)} – ${fmt(state.vStart + state.duration)}`;
}
new ResizeObserver(scheduleRender).observe($('#laneVideo'));

// =====================================================================
// Controles
// =====================================================================
function paintRange(r) {
  r.style.setProperty('--p', `${((r.value - r.min) / (r.max - r.min)) * 100}%`);
}

function syncUI() {
  normalize();
  const dr = $('#duration');
  dr.max = maxDur();
  dr.value = state.duration;
  $('#durOut').textContent = `${state.duration.toFixed(1)} s`;
  showLimit($('#editorLimit'), state.vDur);
  $('#volume').value = state.volume;
  $('#volOut').textContent = `${Math.round(state.volume * 100)}%`;

  const custom = !!state.customAudio;
  $('#customLaneWrap').classList.toggle('hidden', !custom);
  $('#customName').textContent = state.customName;
  const row = $('.sound-row');
  row.classList.toggle('warn', !activeBuf());
  $('#soundInfo').textContent = custom ? 'Sonido elegido por vos' : state.videoAudio ? 'Sonido del video' : 'Este video no tiene sonido';
  row.querySelector('label').firstChild.textContent = custom ? 'Cambiar sonido' : state.videoAudio ? 'Usar otro sonido' : 'Agregar sonido';

  $$('input[type=range]').forEach(paintRange);
  renderAll();
}

let restartTimer = 0;
const restartSoon = () => { clearTimeout(restartTimer); restartTimer = setTimeout(startPreview, 250); };

$('#duration').addEventListener('input', (e) => {
  state.duration = Number(e.target.value);
  syncUI();
  lanes.forEach((l) => l.ensureVisible());
  requestSeek(state.vStart);
  restartSoon();
});
$('#volume').addEventListener('input', (e) => {
  state.volume = Number(e.target.value);
  $('#volOut').textContent = `${Math.round(state.volume * 100)}%`;
  paintRange(e.target);
  if (isPlaying()) restartSoon();
});
$('#bigPlay').addEventListener('click', togglePreview);

document.addEventListener('keydown', (e) => {
  if (!state.ready || e.target.closest('input, textarea')) return;
  if (!$$('.modal').every((m) => m.classList.contains('hidden'))) return;
  if (e.code === 'Space') { e.preventDefault(); togglePreview(); }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    applyDrag('move', 'video', snapshot(), (e.shiftKey ? 1 : 0.1) * (e.key === 'ArrowLeft' ? -1 : 1));
    laneVideo.ensureVisible();
    requestSeek(state.vStart);
    syncUI();
    if (isPlaying()) restartSoon();
  }
});

// =====================================================================
// Otro sonido
// =====================================================================
async function loadCustomAudio(blob, name) {
  showLoading('Leyendo el sonido…');
  try {
    const buf = await decodeAudio(blob);
    if (isSilent(buf)) throw new Error('está en silencio');
    stopPreview();
    Object.assign(state, { customAudio: buf, customPeaks: computePeaks(buf), customName: name, cStart: 0 });
    segCache.key = '';
    normalize();
    laneAudio.initialView();
    syncUI();
    hideLoading();
    toast('Arrastrá la pista celeste para elegir qué parte suena', 'ok');
    startPreview();
  } catch (e) {
    hideLoading();
    toast(`No pude usar ese sonido: ${e.message}`, 'error');
  }
}

$('#audioFile').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) loadCustomAudio(f, f.name.replace(/\.[^.]+$/, ''));
  e.target.value = '';
});
$('#removeSound').addEventListener('click', () => {
  stopPreview();
  Object.assign(state, { customAudio: null, customPeaks: null, customName: '', cStart: 0 });
  segCache.key = '';
  syncUI();
  if (state.videoAudio) startPreview();
});

// =====================================================================
// Enlaces: YouTube y TikTok se ven dentro de la ventana
// =====================================================================
const link = {
  platform: '', url: '', ready: false, dur: 0, direct: null, title: '',
  start: 0, len: 3, t: 0, paused: true, previewing: false,
};
const player = $('#player');
const linkMax = () => Math.max(MIN_DUR, Math.min(MAX_DUR, link.dur || MAX_DUR));
let cmdSeq = 0;
const cmdWaiters = new Map();

function youtubeId(u) {
  const h = u.hostname.replace(/^www\.|^m\./, '');
  if (h === 'youtu.be') return u.pathname.slice(1).split('/')[0];
  if (/(^|\.)youtube(-nocookie)?\.com$/.test(h)) {
    if (u.searchParams.get('v')) return u.searchParams.get('v');
    const m = u.pathname.match(/^\/(shorts|embed|live|v)\/([\w-]{6,})/);
    if (m) return m[2];
  }
  return null;
}
function youtubeStart(u) {
  const t = u.searchParams.get('t') || u.searchParams.get('start') || '';
  const m = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}
const UNSUPPORTED = /(^|\.)(instagram\.com|facebook\.com|fb\.watch|twitter\.com|x\.com|vimeo\.com|twitch\.tv|reddit\.com|threads\.net)$/i;

async function loadFromUrl(raw) {
  let u;
  try {
    u = new URL(raw.trim());
    if (!/^https?:$/.test(u.protocol)) throw new Error();
  } catch {
    toast('Ese enlace no es válido', 'error');
    return;
  }
  const yt = youtubeId(u);
  if (yt) {
    const t0 = youtubeStart(u);
    return openPlayer('YouTube', u.href,
      `https://www.youtube.com/embed/${yt}?autoplay=1&playsinline=1&rel=0&modestbranding=1&start=${t0}&widget_referrer=${encodeURIComponent('https://www.google.com/')}`,
      false,
      // Plan B: la página normal de YouTube, mostrando solo el video.
      `https://www.youtube.com/watch?v=${yt}${t0 ? `&t=${t0}s` : ''}`);
  }
  if (/(^|\.)tiktok\.com$/i.test(u.hostname)) {
    // El reproductor embebido de TikTok solo muestra "Mirá este video en TikTok":
    // la extensión abre el enlace en una pestaña de fondo y descarga el video.
    if (!IN_EXT) { toast('Los enlaces de TikTok funcionan desde la extensión', 'error'); return; }
    showLoading('Descargando el video de TikTok…');
    try {
      const r = await chrome.runtime.sendMessage({ type: 'tiktok', url: u.href });
      if (!r?.ok) throw new Error(r?.error || 'No se pudo descargar');
      const rec = await getMedia(r.id);
      if (!rec) throw new Error('El video no llegó');
      await loadVideoBlob(rec.blob, rec.meta?.name || 'TikTok');
    } catch (e) {
      hideLoading();
      toast(`TikTok: ${e.message}. Si sigue fallando, descargalo y subilo.`, 'error', 7000);
    }
    return;
  }
  if (UNSUPPORTED.test(u.hostname)) {
    toast('Por ahora funciona con YouTube, TikTok o un enlace directo a un video (.mp4). Si lo tenés descargado, subilo.', 'error', 6500);
    return;
  }
  try {
    await loadDirect(u.href, decodeURIComponent(u.pathname.split('/').pop() || u.hostname));
  } catch (e) {
    hideLoading();
    toast(e.message, 'error', 6000);
  }
}

async function loadDirect(url, name, opts) {
  showLoading('Descargando el video…', true);
  let res;
  try { res = await fetch(url, { credentials: 'include' }); } catch { throw new Error('No se pudo descargar ese enlace'); }
  if (!res.ok) throw new Error(`No se pudo descargar (HTTP ${res.status})`);
  const type = res.headers.get('content-type') || '';
  if (/text\/html/i.test(type)) throw new Error('Ese enlace es una página, no un video. Probá con un enlace de YouTube o TikTok, o subí el archivo.');
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    setLoadingProgress(total ? got / total : null, `Descargando… ${mb(got)}`);
  }
  const blob = new Blob(chunks, { type: type.split(';')[0] || 'video/mp4' });
  if (blob.size < 2048) throw new Error('El archivo descargado está vacío');
  return loadVideoBlob(blob, name, opts);
}

// Reglas de red solo para esta ventana: YouTube pide un Referer para el reproductor
// embebido y el CDN de TikTok pide el de tiktok.com para descargar.
let rulesReady = null;
function setupNetRules() {
  if (!IN_EXT || !chrome.declarativeNetRequest) return Promise.resolve();
  return (rulesReady ||= (async () => {
    const tab = await chrome.tabs.getCurrent();
    if (!tab) return;
    const header = (v) => ({ type: 'modifyHeaders', requestHeaders: [{ header: 'referer', operation: 'set', value: v }] });
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [1, 2, 3],
      addRules: [
        { id: 1, priority: 1, action: header('https://www.google.com/'),
          condition: { tabIds: [tab.id], requestDomains: ['youtube.com', 'youtube-nocookie.com'], resourceTypes: ['sub_frame'] } },
        { id: 2, priority: 1, action: header('https://www.tiktok.com/'),
          condition: { tabIds: [tab.id], resourceTypes: ['xmlhttprequest'],
            requestDomains: ['tiktok.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokv.com', 'tiktokv.us', 'byteoversea.com', 'ibytedtos.com'] } },
        // Deja que la página normal de YouTube (plan B) y la de TikTok se muestren dentro de esta ventana.
        { id: 3, priority: 1,
          action: { type: 'modifyHeaders', responseHeaders: [
            { header: 'x-frame-options', operation: 'remove' },
            { header: 'content-security-policy', operation: 'remove' },
          ] },
          condition: { tabIds: [tab.id], requestDomains: ['youtube.com', 'tiktok.com'], resourceTypes: ['sub_frame'] } },
      ],
    });
  })().catch((e) => console.warn('Stickersito: reglas de red', e)));
}

function playerStatus(msg, error = false) {
  const el = $('#playerStatus');
  el.classList.toggle('hidden', !msg);
  el.classList.toggle('error', error);
  el.querySelector('span').textContent = msg || '';
}

async function openPlayer(platform, url, embed, vertical, fallback = null) {
  stopPreview();
  thumbJob++;
  state.ready = false;
  Object.assign(link, { platform, url, fallback, ready: false, dur: 0, direct: null, title: '', start: 0, t: 0, paused: true, previewing: false });
  $('#welcome').classList.add('hidden');
  $('#editor').classList.add('hidden');
  $('#linkView').classList.remove('hidden');
  $('#btnNew').classList.remove('hidden');
  $('#playerWrap').classList.toggle('vertical', vertical);
  $('#limitInfo').textContent = '';
  playerStatus(`Cargando el video de ${platform}…`);
  syncLink();
  await setupNetRules();
  loadPlayer(embed, fallback ? 15000 : 30000);
}

function loadPlayer(src, wait) {
  player.src = src;
  clearTimeout(link.timer);
  link.timer = setTimeout(() => { if (!link.ready) playerFailed(''); }, wait);
}

// Si el reproductor embebido falla, probamos el plan B antes de rendirnos.
function playerFailed(error) {
  clearTimeout(link.timer);
  if (link.ready) return;
  if (link.fallback) {
    const next = link.fallback;
    link.fallback = null;
    playerStatus('Probando otra forma de cargar el video…');
    loadPlayer(next, 35000);
    return;
  }
  playerStatus(error && error !== 'no-video'
    ? `${link.platform} no deja mostrar este video acá (${error}). Descargalo y subilo.`
    : `No pude leer el video de ${link.platform}. Probá de nuevo o descargalo y subilo.`, true);
}

// El agente corre dentro del reproductor (embed-agent.js).
player.addEventListener('load', () => {
  if (!IN_EXT || !player.src) return;
  chrome.tabs.getCurrent().then((tab) => tab && chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true }, files: ['embed-agent.js'],
  })).catch(() => {});
});

function sendCmd(cmd, extra = {}) {
  const id = ++cmdSeq;
  let origin = '';
  try { origin = new URL(player.src).origin; } catch { /* sin reproductor */ }
  if (origin.startsWith('https://')) player.contentWindow?.postMessage({ ss: 'cmd', cmd, id, ...extra }, origin);
  return new Promise((resolve, reject) => cmdWaiters.set(id, { resolve, reject }));
}

window.addEventListener('message', (e) => {
  const d = e.data;
  if (e.source !== player.contentWindow || d?.ss !== 'agent') return;
  if (d.type === 'ready') {
    clearTimeout(link.timer);
    Object.assign(link, { ready: true, dur: d.duration, direct: d.direct, title: d.title || link.platform });
    link.len = clamp(link.len, MIN_DUR, linkMax());
    link.start = clamp(d.t || 0, 0, Math.max(0, link.dur - link.len));
    playerStatus('');
    syncLink();
  } else if (d.type === 'file') {
    // TikTok: el video completo llegó descargado, va directo al editor.
    clearTimeout(link.timer);
    link.ready = true;
    playerStatus('Abriendo el video…');
    loadVideoBlob(d.file, d.title || link.platform).then((ok) => {
      if (ok) leaveLink();
      else { link.ready = false; playerFailed(''); }
    });
  } else if (d.type === 'error') {
    playerFailed(d.error);
  } else if (d.type === 'state') {
    link.t = d.t;
    link.paused = d.paused;
    if (link.previewing && d.paused) link.previewing = false;
    drawLinkPlayhead();
  } else if (d.type === 'progress') {
    setLoadingProgress(d.frac, `Grabando el momento… ${Math.round(d.frac * 100)}%`);
  } else if (d.type === 'result') {
    const w = cmdWaiters.get(d.id);
    cmdWaiters.delete(d.id);
    if (w) d.ok ? w.resolve(d) : w.reject(new Error(d.error || 'Falló el reproductor'));
  }
});

// "El video dura X · tu sticker puede durar hasta Y s"
function showLimit(el, dur) {
  el.textContent = '';
  if (!dur) return;
  const max = Math.max(MIN_DUR, Math.min(MAX_DUR, dur));
  const b = document.createElement('b');
  const total = dur < 60 ? `${(Math.floor(dur * 10) / 10).toFixed(1)} s` : fmt(Math.floor(dur)).replace(/\.\d$/, '');
  b.textContent = `El video dura ${total}`;
  const pill = document.createElement('span');
  pill.className = 'max';
  const m = Math.floor(max * 10) / 10;
  pill.textContent = `tu sticker puede durar hasta ${m.toFixed(m % 1 ? 1 : 0)} s`;
  el.append(b, ' · ', pill);
}

function syncLink() {
  const max = linkMax();
  link.len = clamp(link.len, MIN_DUR, max);
  link.start = clamp(link.start, 0, Math.max(0, link.dur - link.len));
  const dur = $('#linkDur');
  dur.max = max;
  dur.value = link.len;
  paintRange(dur);
  $('#linkDurOut').textContent = `${link.len.toFixed(1)} s`;
  $('#linkTotal').textContent = link.dur ? fmt(link.dur).replace(/\.\d$/, '') : '';
  $('#linkRange').textContent = link.ready ? `${fmt(link.start)} → ${fmt(link.start + link.len)}` : '';
  if (link.ready) showLimit($('#limitInfo'), link.dur);
  const win = $('#linkTrack .win');
  win.style.display = link.ready ? '' : 'none';
  if (link.ready) {
    win.style.left = `${(link.start / link.dur) * 100}%`;
    win.style.width = `${(link.len / link.dur) * 100}%`;
  }
  for (const b of ['#linkPreview', '#linkUse', '#markStart', '#linkDur']) $(b).disabled = !link.ready;
  $$('[data-nudge]').forEach((b) => (b.disabled = !link.ready));
  drawLinkPlayhead();
}

function drawLinkPlayhead() {
  const ph = $('#linkTrack .playhead');
  ph.classList.toggle('show', link.ready);
  if (link.ready) ph.style.left = `${(link.t / link.dur) * 100}%`;
}

function seekPlayer(t) { if (link.ready) sendCmd('seek', { t }).catch(() => {}); }

// Arrastre del recuadro sobre la barra del video
(() => {
  const track = $('#linkTrack');
  let drag = null;
  track.addEventListener('pointerdown', (e) => {
    if (!link.ready) return;
    const r = track.getBoundingClientRect();
    const tAt = (x) => clamp(((x - r.left) / r.width) * link.dur, 0, link.dur);
    const mode = e.target.classList.contains('l') ? 'l' : e.target.classList.contains('r') ? 'r' : e.target.closest('.win') ? 'move' : 'jump';
    if (mode === 'jump') link.start = tAt(e.clientX) - link.len / 2;
    drag = { mode, tAt, x0: e.clientX, s0: link.start, e0: link.start + link.len };
    track.setPointerCapture(e.pointerId);
    syncLink();
  });
  track.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dt = ((e.clientX - drag.x0) / track.clientWidth) * link.dur;
    if (drag.mode === 'move' || drag.mode === 'jump') link.start = drag.s0 + dt;
    else if (drag.mode === 'l') {
      const s = clamp(drag.s0 + dt, Math.max(0, drag.e0 - linkMax()), drag.e0 - MIN_DUR);
      link.start = s;
      link.len = drag.e0 - s;
    } else {
      link.len = clamp(drag.e0 + dt - drag.s0, MIN_DUR, Math.min(linkMax(), link.dur - drag.s0));
    }
    syncLink();
  });
  const end = () => { if (drag) { drag = null; seekPlayer(link.start); } };
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);
})();

$('#linkDur').addEventListener('input', (e) => { link.len = +e.target.value; syncLink(); });
$('#markStart').addEventListener('click', () => { link.start = link.t; syncLink(); });
$$('[data-nudge]').forEach((b) => b.addEventListener('click', () => {
  link.start += +b.dataset.nudge;
  syncLink();
  seekPlayer(link.start);
}));
$('#linkPreview').addEventListener('click', () => {
  link.previewing = true;
  sendCmd('play', { start: link.start, dur: link.len }).catch((e) => toast(e.message, 'error'));
});

$('#linkUse').addEventListener('click', async () => {
  const opts = { start: link.start, duration: link.len };
  const name = link.title || link.platform;
  if (link.direct) {
    try {
      await sendCmd('pause').catch(() => {});
      if (await loadDirect(link.direct, name, opts)) { leaveLink(); return; }
    } catch { /* si no se puede descargar, grabamos el momento */ }
  }
  showLoading('Grabando el momento… 0%', true);
  try {
    const r = await sendCmd('record', { start: link.start, dur: link.len });
    if (!r.blob?.size) throw new Error('No se pudo grabar el video');
    if (await loadVideoBlob(r.blob, name, { start: 0, duration: link.len })) leaveLink();
  } catch (e) {
    hideLoading();
    toast(`No se pudo usar ese momento: ${e.message}`, 'error', 6000);
  }
});

function leaveLink() {
  $('#linkView').classList.add('hidden');
  player.removeAttribute('src');
  player.src = 'about:blank';
  link.ready = false;
}

// Videos o enlaces que llegan desde el menú contextual
async function checkPending() {
  if (!IN_EXT) return;
  const { pendingMedia, pendingLink } = await chrome.storage.session.get(['pendingMedia', 'pendingLink']);
  if (pendingLink) {
    await chrome.storage.session.remove('pendingLink');
    loadFromUrl(pendingLink.url);
  }
  if (!pendingMedia) return;
  await chrome.storage.session.remove('pendingMedia');
  showLoading('Abriendo el video…');
  try {
    const rec = await getMedia(pendingMedia.id);
    if (!rec) throw new Error('El video ya no está disponible.');
    await loadVideoBlob(rec.blob, rec.meta?.name || 'Video');
  } catch (e) {
    hideLoading();
    toast(e.message, 'error');
  }
}
if (IN_EXT) {
  chrome.storage.session.onChanged.addListener((c) => { if (c.pendingMedia?.newValue || c.pendingLink?.newValue) checkPending(); });
}

// =====================================================================
// Crear el sticker con sonido (WebP animado + Ogg/Opus) y enviarlo
// =====================================================================
let exporting = false;
let result = null; // { webp, ogg, info, webpUrl, oggUrl }
let resultAudio = null;

function setExportProgress(frac, label = 'Creando sticker…') {
  const box = $('#exportProg');
  box.classList.toggle('hidden', frac == null);
  if (frac != null) {
    box.querySelector('i').style.width = `${Math.round(frac * 100)}%`;
    box.querySelector('span').textContent = `${label} ${Math.round(frac * 100)}%`;
  }
}

async function captureFrames(fps, onProgress) {
  const n = Math.max(1, Math.round(state.duration * fps));
  const cv = new OffscreenCanvas(SIZE, SIZE);
  const g = cv.getContext('2d');
  const maxT = Math.max(0, state.vDur - 0.01);
  const frames = [];
  for (let i = 0; i < n; i++) {
    await seekTo(video, Math.min(state.vStart + (i + 0.5) / fps, maxT));
    g.clearRect(0, 0, SIZE, SIZE);
    drawFrame(g, SIZE, SIZE);
    frames.push(await createImageBitmap(cv));
    if (i % 5 === 0) onProgress(i / n);
  }
  return frames;
}

async function createSticker() {
  if (!state.ready || exporting) return;
  stopPreview();
  const seg = getSegment();
  if (!seg) { toast('El sticker necesita sonido: tocá “Agregar sonido”.', 'error'); return; }

  exporting = true;
  $('#exportBtn').disabled = true;
  setExportProgress(0);
  let frames = [];
  try {
    const fps = state.duration <= 3 ? 24 : state.duration <= 6 ? 18 : 15;
    frames = await captureFrames(fps, (f) => setExportProgress(f * 0.45, 'Leyendo cuadros…'));
    setExportProgress(0.45, 'Codificando sonido…');
    const ogg = await encodeStickerAudio(seg);
    const soundSha = await sha256b64(ogg);
    const webp = await encodeStickerWebp(frames, fps, state.duration, stickerMeta(soundSha),
      (f) => setExportProgress(0.5 + f * 0.5, 'Armando sticker…'));
    showResult({
      webp: new Blob([webp.bytes], { type: 'image/webp' }),
      ogg: new Blob([ogg], { type: 'audio/ogg; codecs=opus' }),
      info: { side: webp.side, seconds: Math.max(1, Math.round(state.duration)), soundSha },
    });
  } catch (e) {
    toast(`No se pudo crear el sticker: ${e.message}`, 'error', 6000);
  } finally {
    frames.forEach((b) => b.close());
    exporting = false;
    $('#exportBtn').disabled = false;
    setExportProgress(null);
    requestSeek(state.vStart);
  }
}

function showResult(r) {
  if (result) { URL.revokeObjectURL(result.webpUrl); URL.revokeObjectURL(result.oggUrl); }
  result = { ...r, webpUrl: URL.createObjectURL(r.webp), oggUrl: URL.createObjectURL(r.ogg) };
  resultAudio = new Audio(result.oggUrl);
  resultAudio.onplay = () => $('#resultMedia').classList.add('playing');
  resultAudio.onended = resultAudio.onpause = () => $('#resultMedia').classList.remove('playing');
  $('#resultImg').src = result.webpUrl;
  $('#resultMeta').textContent = `${r.info.side}×${r.info.side} · ${state.duration.toFixed(1)} s · sticker ${Math.round(r.webp.size / 1024)} KB + sonido ${Math.round(r.ogg.size / 1024)} KB`;
  setWaHint('');
  $('#resultModal').classList.remove('hidden');
  refreshWhatsApp();
  resultAudio.play().catch(() => {});
}

$('#resultMedia').addEventListener('click', () => {
  if (!resultAudio) return;
  resultAudio.currentTime = 0;
  resultAudio.play().catch(() => {});
});

function setWaHint(text, kind = '') {
  const el = $('#waHint');
  el.textContent = text;
  el.className = `wa-hint ${kind}`;
}

let waState = null;
let sending = false;
async function refreshWhatsApp() {
  if (sending || $('#resultModal').classList.contains('hidden')) return;
  const btn = $('#sendWA');
  if (!IN_EXT) { btn.disabled = true; $('#sendWALabel').textContent = 'Enviar a WhatsApp'; return; }
  const st = await chrome.runtime.sendMessage({ type: 'waStatus' }).catch(() => null);
  if (sending) return; // se tocó Enviar mientras se consultaba
  waState = st;
  if (!waState?.open) {
    btn.disabled = false;
    $('#sendWALabel').textContent = 'Abrir WhatsApp Web';
  } else if (!waState.ready) {
    btn.disabled = true;
    $('#sendWALabel').textContent = 'WhatsApp Web está cargando…';
  } else if (!waState.chat) {
    btn.disabled = true;
    $('#sendWALabel').textContent = 'Abrí un chat en WhatsApp Web';
  } else {
    btn.disabled = false;
    $('#sendWALabel').textContent = `Enviar a ${waState.chat}`;
  }
}
setInterval(refreshWhatsApp, 2000);
window.addEventListener('focus', refreshWhatsApp);

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

$('#sendWA').addEventListener('click', async () => {
  if (!result || sending) return;
  sending = true;
  const target = waState; // el chat que mostraba el botón al tocarlo
  const btn = $('#sendWA');
  btn.disabled = true;
  $('#sendWALabel').textContent = 'Enviando…';
  setWaHint('');
  try {
    const r = await chrome.runtime.sendMessage({
      type: 'waSend',
      webpB64: bytesToB64(new Uint8Array(await result.webp.arrayBuffer())),
      oggB64: bytesToB64(new Uint8Array(await result.ogg.arrayBuffer())),
      info: { ...result.info, chatId: target?.chatId, chatName: target?.chat },
      tabId: target?.tabId,
    });
    if (!r?.ok) throw new Error(r?.error || 'No se pudo enviar');
    setWaHint(`¡Enviado a ${r.chat}! Se escucha tocando el 🔊 del sticker.`, 'ok');
    toast('¡Sticker enviado! 🎉', 'ok');
  } catch (e) {
    setWaHint(e.message, 'error');
  } finally {
    sending = false;
    refreshWhatsApp();
  }
});

// ---------- Alternativa: video MP4 con sonido ----------
const MIMES = [
  ['mp4', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2'],
  ['mp4', 'video/mp4;codecs=avc1,mp4a'],
  ['mp4', 'video/mp4'],
  ['webm', 'video/webm;codecs=vp9,opus'],
  ['webm', 'video/webm'],
];
const pickMime = () => MIMES.find(([, m]) => window.MediaRecorder && MediaRecorder.isTypeSupported(m));

async function downloadMp4() {
  const picked = pickMime();
  if (!picked || exporting) return;
  const [ext, mime] = picked;
  closeModals();
  exporting = true;
  setExportProgress(0, 'Creando video…');
  const cv = document.createElement('canvas');
  cv.width = SIZE; cv.height = SIZE;
  const g = cv.getContext('2d');
  try {
    const c = ctx();
    if (c.state !== 'running') await c.resume();
    const seg = getSegment();
    const vstream = cv.captureStream(30);
    const tracks = [...vstream.getVideoTracks()];
    let src = null;
    if (seg) {
      const dest = c.createMediaStreamDestination();
      src = c.createBufferSource();
      src.buffer = seg;
      src.connect(dest);
      tracks.push(...dest.stream.getAudioTracks());
    }
    const rec = new MediaRecorder(new MediaStream(tracks), { mimeType: mime, videoBitsPerSecond: 2_000_000, audioBitsPerSecond: 128_000 });
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const stopped = new Promise((r) => (rec.onstop = r));
    await seekTo(video, state.vStart);
    drawFrame(g, SIZE, SIZE);
    await video.play().catch(() => {});
    rec.start(100);
    const t0 = c.currentTime;
    src?.start(t0);
    await new Promise((resolve) => {
      const step = () => {
        const el = c.currentTime - t0;
        drawFrame(g, SIZE, SIZE);
        setExportProgress(Math.min(1, el / state.duration), 'Creando video…');
        if (el >= state.duration) return resolve();
        requestAnimationFrame(step);
      };
      step();
    });
    video.pause();
    rec.stop();
    await stopped;
    vstream.getTracks().forEach((t) => t.stop());
    const url = URL.createObjectURL(new Blob(chunks, { type: mime.split(';')[0] }));
    const a = document.createElement('a');
    const base = (state.name || 'sticker').replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[^\w\- áéíóúñÁÉÍÓÚÑ]+/g, '').trim().slice(0, 40).replace(/\s+/g, '-') || 'sticker';
    a.href = url;
    a.download = `stickersito-${base}.${ext}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) {
    toast(`No se pudo crear el video: ${e.message}`, 'error');
  } finally {
    exporting = false;
    setExportProgress(null);
    requestSeek(state.vStart);
  }
}

$('#downloadMp4').addEventListener('click', downloadMp4);
$('#exportBtn').addEventListener('click', createSticker);

// =====================================================================
// Modales, nuevo, arrastrar y pegar
// =====================================================================
function closeModals() {
  $$('.modal').forEach((m) => m.classList.add('hidden'));
  resultAudio?.pause();
}
$$('.modal').forEach((m) => m.addEventListener('click', (e) => {
  if (e.target === m || e.target.closest('[data-close]')) closeModals();
}));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModals(); });

$('#btnNew').addEventListener('click', () => {
  stopPreview();
  thumbJob++;
  state.ready = false;
  $('#editor').classList.add('hidden');
  if (!$('#linkView').classList.contains('hidden')) leaveLink();
  $('#welcome').classList.remove('hidden');
  $('#btnNew').classList.add('hidden');
  $('#urlInput').value = '';
});

$('#urlForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#urlInput').value.trim();
  if (v) loadFromUrl(v); else $('#urlInput').focus();
});
$('#videoFile').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) loadVideoBlob(f, f.name);
  e.target.value = '';
});

let dragDepth = 0;
document.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const f = e.dataTransfer.files[0];
  if (f) {
    if (state.ready && f.type.startsWith('audio/')) loadCustomAudio(f, f.name.replace(/\.[^.]+$/, ''));
    else if (f.type.startsWith('video/') || /\.(mp4|webm|mov|mkv|m4v)$/i.test(f.name)) loadVideoBlob(f, f.name);
    else toast('Ese archivo no es un video', 'error');
    return;
  }
  const url = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
  if (url && /^https?:\/\//i.test(url.trim())) loadFromUrl(url.trim().split('\n')[0]);
});

document.addEventListener('paste', (e) => {
  if (e.target.closest?.('input, textarea')) return;
  const f = e.clipboardData.files[0];
  if (f && f.type.startsWith('video/')) { loadVideoBlob(f, f.name); return; }
  const text = e.clipboardData.getData('text').trim();
  if (/^https?:\/\//i.test(text)) loadFromUrl(text);
});

// =====================================================================
// Inicio
// =====================================================================
$$('input[type=range]').forEach(paintRange);
syncLink();
checkPending();
