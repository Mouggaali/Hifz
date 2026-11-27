// Achtergrondtaak: draait het Koran-spraakmodel van Tarteel (whisper-base-ar-quran) in de browser.
// Zo blijft de app soepel terwijl het model rekent.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';

const MODEL = 'whisper-base-ar-quran';
env.allowRemoteModels = false;               // alleen het model dat bij de app hoort
env.allowLocalModels = true;
env.localModelPath = new URL('./models/', self.location.href).href;
env.useBrowserCache = true;                  // na de eerste keer uit de cache van de browser
// Meer rekenkernen als de pagina dat toestaat (zie de headers in sw.js); laat er één vrij voor de app.
if (self.crossOriginIsolated) env.backends.onnx.wasm.numThreads = Math.max(1, Math.min(6, (navigator.hardwareConcurrency || 2) - 1));

let asr = null;
let loading = null;

function load(encoderDtype) {
  if (!loading) {
    loading = pipeline('automatic-speech-recognition', MODEL, {
      device: 'wasm',
      dtype: { encoder_model: encoderDtype || 'q8', decoder_model_merged: 'q8' },
      progress_callback: p => self.postMessage({ type: 'progress', p })
    }).then(p => { asr = p; return p; });
  }
  return loading;
}

self.onmessage = async e => {
  const m = e.data;
  if (m.type === 'load') {
    try {
      await load(m.encoderDtype);
      // eenmalig opwarmen, zodat de eerste echte opname niet extra lang duurt
      await asr(new Float32Array(16000), { language: 'arabic', task: 'transcribe' });
      self.postMessage({ type: 'ready' });
    } catch (err) {
      loading = null;
      self.postMessage({ type: 'error', message: String((err && err.message) || err) });
    }
  } else if (m.type === 'transcribe') {
    const t0 = performance.now();
    try {
      await load(m.encoderDtype);
      const out = await asr(m.audio, { language: 'arabic', task: 'transcribe' });
      self.postMessage({ type: 'result', id: m.id, text: (out && out.text) || '', ms: Math.round(performance.now() - t0), secs: m.audio.length / 16000 });
    } catch (err) {
      self.postMessage({ type: 'result', id: m.id, text: '', error: String((err && err.message) || err) });
    }
  }
};
