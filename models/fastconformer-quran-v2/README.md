# FastConformer Quran (aangepast voor de browser)

Dit is een omgezette versie van het spraakmodel
[mohammed/fastconformer-quran-ar](https://huggingface.co/mohammed/fastconformer-quran-ar)
(checkpoint `phase3_full/phase3_full_wer0.0014.nemo`). Dat model is een fijnafgestelde versie van
[nvidia/stt_ar_fastconformer_hybrid_large_pcd_v1.0](https://huggingface.co/nvidia/stt_ar_fastconformer_hybrid_large_pcd_v1.0),
getraind op [tarteel-ai/everyayah](https://huggingface.co/datasets/tarteel-ai/everyayah).

Licentie: [Creative Commons Attribution 4.0 (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/),
dezelfde licentie als het oorspronkelijke model.

## Wat is er veranderd
- Met NVIDIA NeMo 3.0 geëxporteerd naar ONNX: de encoder en het RNN-T-deel (decoder + joint). Het
  CTC-deel wordt niet gebruikt.
- De encoder is verkleind naar 4-bits gewichten (`MatMulNBits`, blokken van 32). De overige gewichten zijn
  als fp16 opgeslagen. Er wordt nog in fp32 gerekend. In browsers met WebGPU draait de encoder op de grafische kaart.
- Het RNN-T-deel is in twee kleine modellen gesplitst: `pred.onnx` (embedding, LSTM en pred-projectie) draait
  alleen na een uitgesproken teken; `joint.onnx` (enc-projectie, relu en uitvoerlaag) beoordeelt een reeks
  audioframes in één keer. De uitkomst is gelijk aan de oorspronkelijke greedy RNN-T-decodering, maar
  ongeveer 5× sneller.
- De encoder is in twee delen gesplitst (`encoder.onnx.part0/1`), omdat GitHub geen bestanden groter dan
  100 MB bewaart. De app plakt ze weer aan elkaar.
- `fb.bin` (mel-filters, 80 × 257) en `win.bin` (Hann-venster, 400) komen uit de NeMo-voorbewerking,
  zodat de app (`fc-core.js`) dezelfde kenmerken kan berekenen. `vocab.json` bevat de 1024
  SentencePiece-stukjes.

## Controle
De app is getest met recitaties van gewone reciteurs (RetaSy-dataset) en van professionele qurra.
Op 51 opnames wijkt de uitgeschreven tekst (zonder tashkeel) bij 5 van de 32 goede recitaties af van
het volledige model.
