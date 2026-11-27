# whisper-tiny-ar-quran (browserversie)

Klein, snel spraakmodel voor Koran-recitatie: de standaard voor herkenning op het eigen apparaat in de Hifz-trainer.

- **Bron:** [tarteel-ai/whisper-tiny-ar-quran](https://huggingface.co/tarteel-ai/whisper-tiny-ar-quran) door Tarteel AI, een fine-tune van [openai/whisper-tiny](https://huggingface.co/openai/whisper-tiny). Tarteel meldt 7,05% woordfouten op hun eigen evaluatieset.
- **Licentie:** Apache License 2.0 (zie `LICENSE`).
- **Gecontroleerd:** `pytorch_model.bin` van de bron had SHA-256 `f26c96202427524ec015bcf25bd932414df0474e538d765c16759f1095757688`, gelijk aan de officiële versie op Hugging Face.

## Wijzigingen ten opzichte van het origineel

1. Omgezet naar ONNX met Optimum 1.23.3 en Transformers 4.46.3 (taak `automatic-speech-recognition-with-past`).
2. De decoder berekent `cache_position` zelf (`range(past_len, past_len + seq_len)`) in plaats van die als invoer te verwachten, zodat hij werkt met Transformers.js 3.8.1.
3. Dynamisch gekwantiseerd naar 8 bit (MatMul en Gather, uint8) met ONNX Runtime 1.32.0.
4. `generation_config.json` is overgenomen van `openai/whisper-tiny`.

De app gebruikt het model niet om vrij te transcriberen maar om de verwachte tekst te controleren (zie de README van de app). Bij gewone reciteurs werkte dat met dit kleine model beter dan met de base-versie, en sneller.

| Bestand | SHA-256 |
|---|---|
| `onnx/encoder_model_quantized.onnx` | `2a20321f52746ab2bbb5e6958f09b7e2c45bc13f7ec7cd65fa10ac1825acdbc1` |
| `onnx/decoder_model_merged_quantized.onnx` | `8953131a57891d0bb08717cc9d854988982f9a245712ad39289f293e89f25b8b` |
