# Hifz-trainer

Een web-app om de Koran te memoriseren. Je reciteert uit je hoofd terwijl de app meeluistert en laat zien welke woorden goed gingen, welke je oversloeg en waar je een hint nodig had.

**Open de app:** https://mouggaali.github.io/Hifz/

## Functies

- **Meeluisteren** met de spraakherkenning van de browser (Chrome of Edge; op Android in Chrome).
- **Proef: Tarteel-model op je eigen apparaat.** Kies bij Herkenning het Koran-spraakmodel van Tarteel ([whisper-base-ar-quran](https://huggingface.co/tarteel-ai/whisper-base-ar-quran), Apache-2.0). Het draait in je browser, je stem verlaat je apparaat niet, en het werkt ook in browsers zonder Google-spraakdienst. Eenmalig ongeveer 110 MB downloaden. Zie [models/whisper-base-ar-quran](models/whisper-base-ar-quran/README.md).
- **Tekst tonen of verbergen:** zichtbaar, alleen het eerste woord, of helemaal verborgen.
- **Stap voor stap leren:** luisteren, meelezen, met hints, uit het hoofd, en daarna de ayat aan elkaar.
- **Herhaalschema:** de app plant zelf wanneer je een ayah herhaalt. Ayat met fouten komen snel terug, foutloze steeds later.
- **Dagplan:** nieuw leren, recent geleerd herhalen en oude stof herhalen.
- **Audio** van Alafasy, Al-Husary en Al-Minshawi, met herhalen en snelheid.
- **Back-up** van je voortgang als bestand, om veilig te bewaren of over te zetten naar een ander apparaat.

## Op je telefoon

Open de link in Chrome op Android en kies in het menu **Toevoegen aan startscherm** (of **App installeren**). Op een iPhone: open de link in Safari, tik op Delen en kies **Zet op beginscherm**.

Je voortgang wordt per apparaat in de browser bewaard. Gebruik **Back-up → Downloaden** op het ene apparaat en **Terugzetten** op het andere om je voortgang mee te nemen.

## Bronnen

- Koran-tekst (Uthmani): [api.alquran.cloud](https://alquran.cloud/api)
- Recitaties: [cdn.islamic.network](https://islamic.network)
- Spraakherkenning: de Web Speech API van de browser (Google bij Chrome, Microsoft bij Edge). Je stem wordt daarvoor naar die dienst gestuurd.
