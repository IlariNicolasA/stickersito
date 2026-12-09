// Codifica un sticker con sonido en el formato de WhatsApp:
//   - WebP animado de 512×512 (máx. 1 MB) con metadatos EXIF que incluyen "sound-sha256".
//   - Audio Ogg/Opus mono a 48 kHz (máx. 1 MB), enlazado por su hash SHA-256.
// Formato adaptado de whatsapp-audio-stickers (MIT), ver THIRD_PARTY_NOTICES.txt.

const te = new TextEncoder();
export const MAX_STICKER_BYTES = 1_000_000;
const MAX_AUDIO_BYTES = 1_000_000;
const SR = 48000;

// ---------------------------------------------------------------- utilidades binarias
function concat(parts) {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function u24(arr, off, v) { arr[off] = v & 255; arr[off + 1] = (v >> 8) & 255; arr[off + 2] = (v >> 16) & 255; }
function riffChunk(fourcc, data) {
  const out = new Uint8Array(8 + data.length + (data.length & 1));
  out.set(te.encode(fourcc), 0);
  new DataView(out.buffer).setUint32(4, data.length, true);
  out.set(data, 8);
  return out;
}
function readChunks(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP') throw new Error('El navegador no generó un WebP válido');
  const chunks = [];
  for (let i = 12; i + 8 <= bytes.length;) {
    const size = dv.getUint32(i + 4, true);
    chunks.push({ fourcc: tag(i), data: bytes.subarray(i + 8, i + 8 + size) });
    i += 8 + size + (size & 1);
  }
  return chunks;
}
const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

export async function sha256b64(bytes) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return btoa(String.fromCharCode(...h));
}

// ---------------------------------------------------------------- WebP animado
async function encodeFrame(bitmap, quality, canvas, g) {
  g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await canvas.convertToBlob({ type: 'image/webp', quality });
  if (blob.type !== 'image/webp') throw new Error('Este navegador no puede generar WebP');
  const parts = readChunks(new Uint8Array(await blob.arrayBuffer()))
    .filter((c) => c.fourcc === 'ALPH' || c.fourcc === 'VP8 ' || c.fourcc === 'VP8L');
  return {
    payload: concat(parts.map((c) => riffChunk(c.fourcc, c.data))),
    hasAlpha: parts.some((c) => c.fourcc !== 'VP8 '),
  };
}

function exifWhatsApp(meta) {
  // TIFF big-endian con un único tag 0x5741 ("WA") que contiene el JSON del sticker.
  const js = te.encode(JSON.stringify(meta));
  const out = new Uint8Array(26 + js.length);
  const dv = new DataView(out.buffer);
  out.set([0x4d, 0x4d, 0x00, 0x2a], 0);
  dv.setUint32(4, 8);
  dv.setUint16(8, 1);
  dv.setUint16(10, 0x5741);
  dv.setUint16(12, 7);
  dv.setUint32(14, js.length);
  dv.setUint32(18, 26);
  dv.setUint32(22, 0);
  out.set(js, 26);
  return out;
}

function buildAnimatedWebp(frames, side, exif) {
  const vp8x = new Uint8Array(10);
  vp8x[0] = 0x02 | (frames.some((f) => f.hasAlpha) ? 0x10 : 0) | 0x08; // animación, alfa, EXIF
  u24(vp8x, 4, side - 1);
  u24(vp8x, 7, side - 1);
  const parts = [riffChunk('VP8X', vp8x), riffChunk('ANIM', new Uint8Array(6))]; // fondo transparente, bucle infinito
  for (const f of frames) {
    const hdr = new Uint8Array(16);
    u24(hdr, 6, side - 1);
    u24(hdr, 9, side - 1);
    u24(hdr, 12, Math.max(1, Math.min(0xffffff, f.durationMs)));
    hdr[15] = 0x02; // cada cuadro reemplaza al anterior
    parts.push(riffChunk('ANMF', concat([hdr, f.payload])));
  }
  parts.push(riffChunk('EXIF', exif));
  const body = concat(parts);
  const riff = new Uint8Array(12);
  riff.set(te.encode('RIFF'), 0);
  new DataView(riff.buffer).setUint32(4, 4 + body.length, true);
  riff.set(te.encode('WEBP'), 8);
  return concat([riff, body]);
}

// bitmaps: cuadros a fps fijo (ImageBitmap de 512×512). Prueba calidades, fps y tamaños hasta entrar en 1 MB.
export async function encodeStickerWebp(bitmaps, fps, durationSec, meta, onProgress = () => {}) {
  const attempts = [
    [512, 1, 0.75], [512, 1, 0.6], [512, 1, 0.45], [512, 1, 0.3],
    [512, 2, 0.45], [512, 2, 0.3], [512, 2, 0.2], [384, 2, 0.3], [320, 3, 0.25],
  ];
  const exif = exifWhatsApp(meta);
  const totalMs = Math.round(durationSec * 1000);
  let lastSize = 0;
  for (let a = 0; a < attempts.length; a++) {
    const [side, step, q] = attempts[a];
    const canvas = new OffscreenCanvas(side, side);
    const g = canvas.getContext('2d');
    const frames = [];
    for (let i = 0; i < bitmaps.length; i += step) {
      const startMs = Math.round((i * 1000) / fps);
      const endMs = i + step >= bitmaps.length ? totalMs : Math.round(((i + step) * 1000) / fps);
      const enc = await encodeFrame(bitmaps[i], q, canvas, g);
      const prev = frames[frames.length - 1];
      // Cuadro idéntico al anterior: se alarga el anterior en vez de repetirlo.
      if (prev && sameBytes(prev.payload, enc.payload)) prev.durationMs += endMs - startMs;
      else frames.push({ ...enc, durationMs: Math.max(1, endMs - startMs) });
      if (i % 10 === 0) onProgress((a + i / bitmaps.length) / attempts.length);
    }
    const bytes = buildAnimatedWebp(frames, side, exif);
    lastSize = bytes.length;
    if (bytes.length <= MAX_STICKER_BYTES) return { bytes, side, fps: fps / step, quality: q, frames: frames.length };
  }
  throw new Error(`El sticker no entra en 1 MB (${Math.round(lastSize / 1000)} KB). Probá con menos duración.`);
}

// ---------------------------------------------------------------- Ogg/Opus
async function toMono48k(buffer) {
  const len = Math.max(1, Math.round(buffer.duration * SR));
  const octx = new OfflineAudioContext(1, len, SR);
  const src = octx.createBufferSource();
  src.buffer = buffer;
  src.connect(octx.destination); // mezcla a mono
  src.start(0);
  return (await octx.startRendering()).getChannelData(0);
}

async function encodeOpusPackets(pcm, bitrate) {
  if (typeof AudioEncoder === 'undefined') throw new Error('Este Chrome no puede codificar Opus (falta WebCodecs). Actualizalo.');
  const base = { codec: 'opus', sampleRate: SR, numberOfChannels: 1, bitrate };
  const candidates = [
    { ...base, bitrateMode: 'variable', opus: { frameDuration: 20000, complexity: 10 } },
    { ...base, opus: { frameDuration: 20000 } },
    base,
  ];
  let config = null;
  for (const c of candidates) {
    try { if ((await AudioEncoder.isConfigSupported(c)).supported) { config = c; break; } } catch { /* siguiente */ }
  }
  if (!config) throw new Error('Este navegador no puede codificar Opus');
  const packets = [];
  let description = null;
  let failure = null;
  const enc = new AudioEncoder({
    output: (chunk, meta) => {
      const b = new Uint8Array(chunk.byteLength);
      chunk.copyTo(b);
      packets.push(b);
      const d = meta?.decoderConfig?.description;
      if (!description && d) description = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    },
    error: (e) => { failure = e; },
  });
  enc.configure(config);
  const BLOCK = 960 * 50;
  for (let i = 0; i < pcm.length; i += BLOCK) {
    const n = Math.min(BLOCK, pcm.length - i);
    const ad = new AudioData({
      format: 'f32-planar', sampleRate: SR, numberOfFrames: n, numberOfChannels: 1,
      timestamp: Math.round((i / SR) * 1e6), data: new Float32Array(pcm.subarray(i, i + n)),
    });
    enc.encode(ad);
    ad.close();
  }
  await enc.flush();
  enc.close();
  if (failure) throw failure;
  let preSkip = 312;
  if (description?.length >= 12 && String.fromCharCode(...description.subarray(0, 8)) === 'OpusHead') {
    preSkip = description[10] | (description[11] << 8);
  }
  return { packets, preSkip };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();
function oggCrc(bytes) {
  let c = 0;
  for (let i = 0; i < bytes.length; i++) c = ((c << 8) ^ CRC_TABLE[((c >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  return c >>> 0;
}
function oggPage(headerType, granule, serial, seq, packets) {
  const lacing = [];
  for (const p of packets) {
    let len = p.length;
    while (len >= 255) { lacing.push(255); len -= 255; }
    lacing.push(len);
  }
  const page = new Uint8Array(27 + lacing.length + packets.reduce((a, p) => a + p.length, 0));
  const dv = new DataView(page.buffer);
  page.set(te.encode('OggS'), 0);
  page[5] = headerType;
  dv.setBigInt64(6, BigInt(granule), true);
  dv.setUint32(14, serial, true);
  dv.setUint32(18, seq, true);
  page[26] = lacing.length;
  page.set(lacing, 27);
  let o = 27 + lacing.length;
  for (const p of packets) { page.set(p, o); o += p.length; }
  dv.setUint32(22, oggCrc(page), true);
  return page;
}
function buildOggOpus(packets, preSkip, totalSamples) {
  const serial = (Math.random() * 0xffffffff) >>> 0;
  const head = new Uint8Array(19);
  head.set(te.encode('OpusHead'), 0);
  head[8] = 1; // versión
  head[9] = 1; // mono
  new DataView(head.buffer).setUint16(10, preSkip, true);
  new DataView(head.buffer).setUint32(12, SR, true);
  const vendor = te.encode('Stickersito');
  const tags = new Uint8Array(16 + vendor.length);
  tags.set(te.encode('OpusTags'), 0);
  new DataView(tags.buffer).setUint32(8, vendor.length, true);
  tags.set(vendor, 12);
  const pages = [oggPage(0x02, 0, serial, 0, [head]), oggPage(0x00, 0, serial, 1, [tags])];
  const finalGranule = preSkip + totalSamples;
  let seq = 2;
  for (let i = 0; i < packets.length; i += 50) {
    const group = packets.slice(i, i + 50);
    const last = i + 50 >= packets.length;
    const granule = last ? finalGranule : Math.min(finalGranule, preSkip + (i + group.length) * 960);
    pages.push(oggPage(last ? 0x04 : 0x00, granule, serial, seq++, group));
  }
  return concat(pages);
}

// AudioBuffer (ya recortado y con volumen) -> Ogg/Opus mono 48 kHz.
export async function encodeStickerAudio(buffer) {
  const pcm = await toMono48k(buffer);
  const { packets, preSkip } = await encodeOpusPackets(pcm, 32000);
  const ogg = buildOggOpus(packets, preSkip, pcm.length);
  if (ogg.length > MAX_AUDIO_BYTES) throw new Error('El audio pesa más de 1 MB');
  // Verificación: que el navegador lo pueda decodificar.
  try {
    await new OfflineAudioContext(1, SR, SR).decodeAudioData(ogg.slice().buffer);
  } catch (e) {
    throw new Error(`El audio generado no se puede reproducir (${e.message})`);
  }
  return ogg;
}

export function stickerMeta(soundSha) {
  return {
    'sticker-pack-id': crypto.randomUUID(),
    'sticker-pack-name': 'Stickersito',
    'sticker-pack-publisher': 'Stickersito',
    emojis: ['🔊'],
    'sound-sha256': soundSha,
  };
}
