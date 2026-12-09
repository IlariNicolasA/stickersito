# Stickersito — extensión de Chrome

Creá stickers con sonido a partir de cualquier video: un MP4 propio, un enlace directo o un video de YouTube, TikTok, Instagram, X…

## Instalación

1. Abrí `chrome://extensions`.
2. Activá **Modo de desarrollador** (arriba a la derecha).
3. **Cargar descomprimida** → elegí la carpeta `sticker-sonoro` del escritorio.
4. Fijá el ícono del mate en la barra de Chrome.

## Cómo se usa

Tocá el ícono: se abre la **ventana flotante de Stickersito** (queda abierta al lado del navegador mientras usás otras pestañas).

1. **Elegí el video**
   - **Pegar un enlace de TikTok**: Stickersito lo abre un momento en una pestaña de fondo, descarga el video entero y lo lleva directo al editor.
   - **Pegar un enlace de YouTube**: el video se carga dentro de la ventana. Arriba ves cuánto dura y **hasta cuánto puede durar tu sticker** (máx. 10 s). Mové el recuadro sobre la barra (o tocá *Empezar donde está el video*), elegí la duración, tocá **Ver momento** para verlo y después **Usar este momento**.
   - **Subir un video** o arrastrarlo a la ventana. Un enlace directo a un `.mp4` también sirve.
   - También: clic derecho en una página o un video → *Crear Stickersito con este video*.
2. **Elegí el momento**: arrastrá el recuadro sobre la tira del video; estirá sus bordes o usá el slider para la duración (hasta 10 s).
3. **Volumen**: un solo slider. Si el video no tiene sonido (o querés otro), **Usar otro sonido** y arrastrá la pista celeste para elegir qué parte suena.
4. **Crear sticker** → arma el sticker con sonido de WhatsApp (WebP animado 512×512 + audio Opus). Tocalo para escucharlo.
5. **Enviar a WhatsApp**: abrí WhatsApp Web en una pestaña, entrá al chat y tocá **Enviar a <chat>**. Llega como sticker; el que lo recibe toca el 🔊 para escucharlo.
   Si preferís, **Descargar como video MP4** baja un video cuadrado con sonido.

Extras: tocá la vista previa para reproducir/pausar, arrastrala para encuadrar, rueda para acercar. `Espacio` reproduce y `← →` mueve el momento.

## WhatsApp

Los **stickers con sonido** de WhatsApp (lanzados en noviembre de 2026) son dos archivos enlazados:
un **WebP animado 512×512** (máx. 1 MB) cuyo EXIF lleva el `sound-sha256` del audio, y un audio **Ogg/Opus** mono 48 kHz que se sube aparte.
Stickersito genera ambos en la ventana y los envía al chat abierto de WhatsApp Web.

⚠️ WhatsApp Web no tiene un botón oficial para esto: Stickersito usa el código interno de WhatsApp Web (y activa localmente la función si tu cuenta todavía no la tiene).
- Puede dejar de funcionar con una actualización de WhatsApp.
- Existe un riesgo de que WhatsApp sancione la cuenta por usar funciones no oficiales.
- Si el que lo recibe tiene una versión vieja de WhatsApp, verá el sticker sin sonido.

## Limitaciones

- Por ahora los enlaces funcionan con YouTube y TikTok (más enlaces directos a videos). Instagram, X y otros: descargá el video y subilo.
- En YouTube el momento elegido se graba en tiempo real (tarda lo mismo que dura). Si justo sale un anuncio, esperá que termine antes de tocar *Usar este momento*.
- Videos que no permiten verse fuera de YouTube/TikTok no se pueden cargar.
- Usalo con contenido que tengas derecho a reutilizar.

## Archivos

| Archivo | Qué hace |
|---|---|
| `manifest.json` | Configuración MV3 |
| `background.js` | Ventana flotante, menú contextual, descarga de enlaces |
| `embed-agent.js` | Corre dentro del reproductor de YouTube/TikTok de la ventana: duración, vista previa y grabación del momento |
| `editor.*` | La ventana de Stickersito: recorte, vista previa y exportación |
| `db.js` | Almacenamiento temporal en IndexedDB |
| `encoder.js` | Arma el WebP animado y el audio Ogg/Opus con los metadatos de WhatsApp |
| `wa-bridge.js`, `wa-main.js` | Envío del sticker desde WhatsApp Web |

Créditos: el formato y la integración con WhatsApp Web se basan en [whatsapp-audio-stickers](https://github.com/KaraBala10/whatsapp-audio-stickers) (MIT), ver `THIRD_PARTY_NOTICES.txt`.
