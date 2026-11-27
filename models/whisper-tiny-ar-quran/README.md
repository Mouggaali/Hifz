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
5. De encoder accepteert elke lengte audio in plaats van altijd 30 s: de positie-tabel wordt afgeknipt op de werkelijke lengte (`Slice` op `embed_positions.weight`) en de invoerlengte is variabel. Bij 30 s is de uitkomst gelijk aan het origineel; de app knipt af op de opname + 0,5 s, wat de encoder ongeveer 3× sneller maakt.

De app gebruikt het model niet om vrij te transcriberen maar om de verwachte tekst te controleren (zie de README van de app). Bij gewone reciteurs werkte dat met dit kleine model beter dan met de base-versie, en sneller.

| Bestand | SHA-256 |
|---|---|
| `onnx/encoder_model_quantized.onnx` | `d4991708ef3c33fa7c0f22da8da116954cc1ddb986e6ebd7e6e4f94e6f37dc8e` |
| `onnx/decoder_model_merged_quantized.onnx` | `8953131a57891d0bb08717cc9d854988982f9a245712ad39289f293e89f25b8b` |
