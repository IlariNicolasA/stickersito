// Corre en el mundo de la página del reproductor de YouTube, antes que su código.
// Dentro de una ventana de extensión el reproductor no recibe un "referrer" y YouTube
// lo rechaza (errores 152/153): le damos uno externo, solo si está dentro de Stickersito.
(() => {
  const parent = location.ancestorOrigins?.[0] || '';
  if (window.top === window || !parent.startsWith('chrome-extension://')) return;
  const ref = 'https://www.google.com/';
  try {
    Object.defineProperty(Document.prototype, 'referrer', { get: () => ref, configurable: true });
  } catch { /* nada */ }
})();
