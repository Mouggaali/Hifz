# Gegevens

## morph.json: wortel en grondvorm van elk woord
Afgeleid van de **Quranic Arabic Corpus** (morfologie versie 0.4, Kais Dukes e.a., University of Leeds,
<https://corpus.quran.com>). De corpus valt onder de GNU General Public License. De bron die hier gebruikt is,
is de gecorrigeerde versie van <https://github.com/mustafa0x/quran-morphology> (`quran-morphology.txt`).

Wat er veranderd is: per woord (surah:ayah:woord) zijn alleen de wortel (`ROOT`), de grondvorm (`LEM`) en
de woordsoort van de stam (naamwoord, werkwoord of partikel) bewaard. Wortels en grondvormen staan
één keer in een lijst, en per woord staat een getal:

`code = ((wortel + 1) × 8192 + (grondvorm + 1)) × 4 + woordsoort`

Hierin is 0 "geen". `s[surah - 1][ayah - 1][woord - 1]` geeft de code van een woord.

De betekenis per woord, de uitspraak en de audio komen niet uit dit bestand. De app haalt ze op bij
de API van quran.com.
