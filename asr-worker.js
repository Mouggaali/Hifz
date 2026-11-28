// Achtergrondtaak: draait het Koran-spraakmodel van Tarteel (whisper-tiny-ar-quran) in de browser
// en controleert per opgenomen stukje welke van de verwachte woorden erin zitten (zie verify-core.js).
import * as T from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
import { createVerifier } from './verify-core.js';

const ALLOWED = ['whisper-tiny-ar-quran-v2'];
T.env.allowRemoteModels = false;               // alleen het model dat bij de app hoort
T.env.allowLocalModels = true;
T.env.localModelPath = new URL('./models/', self.location.href).href;
T.env.useBrowserCache = true;                  // na de eerste keer uit de cache van de browser
// Meer rekenkernen als de pagina dat toestaat (zie de headers in sw.js); laat er één vrij voor de app.
if (self.crossOriginIsolated) T.env.backends.onnx.wasm.numThreads = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1));

// Oude modelversies uit de cache van de browser verwijderen (scheelt tientallen MB).
(async () => {
  try {
    const c = await caches.open('transformers-cache');
    for (const req of await c.keys()) {
      if (/\/models\/whisper-(tiny|base)-ar-quran\//.test(req.url)) await c.delete(req);
    }
  } catch { /* niet erg */ }
})();

const loaded = {}; // modelnaam -> Promise<verifier>
function load(name) {
  if (!ALLOWED.includes(name)) name = ALLOWED[0];
  if (!loaded[name]) {
    loaded[name] = createVerifier(T, name, {
      device: 'wasm',
      progress_callback: p => self.postMessage({ type: 'progress', p, model: name })
    }).catch(err => { delete loaded[name]; throw err; });
  }
  return loaded[name];
}

// Berichten één voor één afhandelen: het model kan niet twee berekeningen tegelijk doen.
let chain = Promise.resolve();
self.onmessage = e => { chain = chain.then(() => handle(e.data)).catch(() => {}); };

async function handle(m) {
  if (m.type === 'load') {
    try {
      await load(m.model);
      self.postMessage({ type: 'ready', model: m.model });
    } catch (err) {
      self.postMessage({ type: 'error', model: m.model, message: String((err && err.message) || err) });
    }
  } else if (m.type === 'verify') {
    try {
      const v = await load(m.model);
      const r = await v.verify(m.audio, m.units, m.context || '');
      self.postMessage({ type: 'verified', id: m.id, scores: r.scores, base: r.base, eot: r.eot, ms: r.ms });
    } catch (err) {
      self.postMessage({ type: 'verified', id: m.id, error: String((err && err.message) || err) });
    }
  } else if (m.type === 'transcribe') {
    try {
      const v = await load(m.model);
      const text = await v.transcribe(m.audio);
      self.postMessage({ type: 'transcribed', id: m.id, text });
    } catch (err) {
      self.postMessage({ type: 'transcribed', id: m.id, text: '', error: String((err && err.message) || err) });
    }
  } else if (m.type === 'prefetch') {
    // basislijn voor het volgende venster alvast berekenen terwijl je reciteert
    try { const v = await load(m.model); await v.prefetch(m.units, m.context || ''); } catch { /* niet erg */ }
  }
};
