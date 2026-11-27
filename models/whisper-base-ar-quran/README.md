# whisper-base-ar-quran (browserversie)

Spraakmodel voor Koran-recitatie, gebruikt door de Hifz-trainer voor herkenning op het eigen apparaat.

- **Bron:** [tarteel-ai/whisper-base-ar-quran](https://huggingface.co/tarteel-ai/whisper-base-ar-quran) door Tarteel AI, een fine-tune van [openai/whisper-base](https://huggingface.co/openai/whisper-base).
- **Licentie:** Apache License 2.0 (zie `LICENSE`).
- **Gecontroleerd:** `pytorch_model.bin` van de bron had SHA-256 `ec75894993a4570a237b2b1c19fd8a448f1e8f6e083cfab699574f7be53874fa`, gelijk aan de officiële versie op Hugging Face.

## Wijzigingen ten opzichte van het origineel

1. Omgezet van PyTorch naar ONNX met Optimum 1.23.3 en Transformers 4.46.3 (taak `automatic-speech-recognition-with-past`).
2. De decoder berekent `cache_position` zelf (`range(past_len, past_len + seq_len)`) in plaats van die als invoer te verwachten, zodat hij werkt met Transformers.js 3.8.1.
3. Dynamisch gekwantiseerd naar 8 bit (MatMul en Gather, uint8) met ONNX Runtime 1.32.0. Encoder en decoder zijn de `_quantized`-bestanden.
4. `generation_config.json` is overgenomen van `openai/whisper-base` (het origineel heeft er geen), voor de taal- en taaktokens.

In een test op recitaties van Alafasy, Al-Husary en Al-Minshawi (Al-Fatiha 2, Al-Mulk 1–2, Al-Ikhlas 1–2) gaf de 8-bit-versie dezelfde uitkomst als de versie met de volledige encoder.

| Bestand | SHA-256 |
|---|---|
| `onnx/encoder_model_quantized.onnx` | `2c621769848a21b02d9b6a502a85ca9245aa93f6cbf86639e01c7a6cb2505959` |
| `onnx/decoder_model_merged_quantized.onnx` | `d6fbf3ea53650e062ad8ba47db99c485dc322daf02b23466c31e86cb255a0189` |
