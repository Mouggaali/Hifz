// Rekenkern voor "controleren tegen de verwachte tekst" met het Tarteel-model (Whisper).
// In plaats van vrij te raden wat je zei, berekent het model in één stap hoe waarschijnlijk elk
// verwacht woord is gegeven de opname. Gebruikt door asr-worker.js (browser) en de tests (Node).
//
// T: de Transformers.js-module (zodat browser en Node elk hun eigen import gebruiken).
export async function createVerifier(T, name, { device = 'wasm', progress_callback, fullWindow = false } = {}) {
  const processor = await T.AutoProcessor.from_pretrained(name);
  const tokenizer = await T.AutoTokenizer.from_pretrained(name);
  const model = await T.WhisperForConditionalGeneration.from_pretrained(name, {
    device,
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    progress_callback
  });
  const gc = model.generation_config;
  const prefix = [gc.decoder_start_token_id, gc.lang_to_id['<|ar|>'], gc.task_to_id.transcribe, gc.no_timestamps_token_id];
  const eot = gc.eos_token_id;
  const enc = t => tokenizer.encode(t, { add_special_tokens: false });

  // Log-kans van token `tok` uit één rij logits (log-softmax alleen waar nodig).
  function logp(data, off, V, tok) {
    let max = -Infinity;
    for (let i = 0; i < V; i++) if (data[off + i] > max) max = data[off + i];
    let sum = 0;
    for (let i = 0; i < V; i++) sum += Math.exp(data[off + i] - max);
    return data[off + tok] - max - Math.log(sum);
  }

  /**
   * audio: Float32Array (16 kHz mono)
   * units: verwachte woorden/woordgroepen in de schrijfwijze van het model, in volgorde
   * context: optioneel woord vóór de eenheden dat (deels) in de opname zit; telt niet mee
   * -> { scores: gemiddelde token-log-kans per eenheid, eot: log-kans op "einde" na elke eenheid, ms }
   */
  // Whisper vult elke opname aan tot 30 s; de encoder (het duurste deel) rekent dan vooral aan stilte.
  // Ons aangepaste model accepteert elke lengte: knip af op de opname + 0,5 s marge (in stappen van 1 s).
  async function features(audio) {
    const { input_features } = await processor(audio);
    if (fullWindow) return input_features;
    const n = Math.min(3000, 100 * Math.ceil(audio.length / 16000 + 0.5));
    const full = input_features.data, F = input_features.dims[1], W = input_features.dims[2];
    const cut = new Float32Array(F * n);
    for (let f = 0; f < F; f++) cut.set(full.subarray(f * W, f * W + n), f * n);
    return new T.Tensor('float32', cut, [1, F, n]);
  }

  async function score(input_features, ctx, toks) {
    const ids = [...prefix, ...ctx, ...toks.flat()];
    const out = await model({
      input_features,
      decoder_input_ids: new T.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length])
    });
    const L = out.logits.dims[1], V = out.logits.dims[2], data = out.logits.data;
    let pos = prefix.length - 1 + ctx.length; // logits op positie p voorspellen token p+1
    const scores = [], eotlp = [];
    for (const t of toks) {
      // Gemiddelde log-kans van de tokens van het woord: een écht fout woord scoort op bijna al
      // zijn tokens laag; een goed woord ná een fout woord alleen op de woordgrens.
      let sum = 0;
      for (let j = 0; j < t.length; j++) sum += logp(data, (pos + j) * V, V, t[j]);
      pos += t.length;
      scores.push(t.length ? sum / t.length : 0);
      eotlp.push(pos < L ? logp(data, pos * V, V, eot) : 0);
    }
    return { scores, eot: eotlp };
  }

  // Dezelfde woorden tegen stilte ("basislijn"): wat het model alleen uit het hoofd kent, scoort daar
  // ook hoog. Echt gesproken woorden scoren met audio duidelijk hoger. De basislijn hangt niet af van
  // de opname, en door de causale decoder is die van een korter venster een begin van die van een
  // langer venster. Daarom wordt hij vooraf berekend (prefetch) terwijl je nog reciteert.
  let silence = null;
  const baseCache = []; // [{ key: context + woorden, scores }]
  async function baseline(units, context) {
    const want = [context, ...units];
    for (const c of baseCache) {
      if (c.words.length >= want.length && want.every((w, i) => c.words[i] === w)) return c.scores.slice(0, units.length);
    }
    if (!silence) silence = await features(new Float32Array(16000));
    const ctx = context ? enc(context) : [];
    const toks = units.map((u, i) => enc((i || ctx.length ? ' ' : '') + u));
    const scores = (await score(silence, ctx, toks)).scores;
    baseCache.unshift({ words: want, scores });
    if (baseCache.length > 12) baseCache.pop();
    return scores;
  }

  async function verify(audio, units, context = '', { withBaseline = true } = {}) {
    const t0 = Date.now();
    const input_features = await features(audio);
    const ctx = context ? enc(context) : [];
    const toks = units.map((u, i) => enc((i || ctx.length ? ' ' : '') + u));
    const r = await score(input_features, ctx, toks);
    if (withBaseline) r.base = await baseline(units, context);
    r.ms = Date.now() - t0;
    return r;
  }

  // eenmalig opwarmen zodat de eerste echte opname niet extra lang duurt
  await verify(new Float32Array(16000), ['بِسْمِ'], '', { withBaseline: false });
  return { verify, prefetch: (units, context = '') => baseline(units, context) };
}
