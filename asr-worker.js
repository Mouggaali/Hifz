// Achtergrondtaak: draait de Koran-spraakmodellen van Tarteel (whisper-tiny/base-ar-quran) in de browser.
// Zo blijft de app soepel terwijl het model rekent.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';

const ALLOWED = ['whisper-tiny-ar-quran', 'whisper-base-ar-quran'];
env.allowRemoteModels = false;               // alleen de modellen die bij de app horen
env.allowLocalModels = true;
env.localModelPath = new URL('./models/', self.location.href).href;
env.useBrowserCache = true;                  // na de eerste keer uit de cache van de browser
// Meer rekenkernen als de pagina dat toestaat (zie de headers in sw.js); laat er één vrij voor de app.
if (self.crossOriginIsolated) env.backends.onnx.wasm.numThreads = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1));

const loaded = {}; // modelnaam -> Promise<pipeline>

function load(name) {
  if (!ALLOWED.includes(name)) name = ALLOWED[0];
  if (!loaded[name]) {
    loaded[name] = pipeline('automatic-speech-recognition', name, {
      device: 'wasm',
      dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
      progress_callback: p => self.postMessage({ type: 'progress', p, model: name })
    }).catch(err => { delete loaded[name]; throw err; });
  }
  return loaded[name];
}

const OPTS = { language: 'arabic', task: 'transcribe' };

self.onmessage = async e => {
  const m = e.data;
  if (m.type === 'load') {
    try {
      const asr = await load(m.model);
      await asr(new Float32Array(16000), OPTS); // eenmalig opwarmen
      self.postMessage({ type: 'ready', model: m.model });
    } catch (err) {
      self.postMessage({ type: 'error', model: m.model, message: String((err && err.message) || err) });
    }
  } else if (m.type === 'transcribe') {
    const t0 = performance.now();
    try {
      const asr = await load(m.model);
      // Normaal ~7 tokens per seconde recitatie (met tashkeel). Een plafond voorkomt dat het model bij
      // ruis of een kort brokje eindeloos doorgaat ("رسسسس…"), wat veel rekentijd kost.
      const secs = m.audio.length / 16000;
      const out = await asr(m.audio, { ...OPTS, max_new_tokens: Math.min(440, Math.ceil(secs * 12) + 12) });
      self.postMessage({ type: 'result', id: m.id, text: (out && out.text) || '', ms: Math.round(performance.now() - t0), secs: m.audio.length / 16000 });
    } catch (err) {
      self.postMessage({ type: 'result', id: m.id, text: '', error: String((err && err.message) || err) });
    }
  }
};
