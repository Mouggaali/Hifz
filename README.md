# Hifz-trainer

Een web-app om de Koran te memoriseren. Je reciteert uit je hoofd terwijl de app meeluistert en laat zien welke woorden goed gingen, welke je oversloeg en waar je een hint nodig had.

**Open de app:** https://mouggaali.github.io/Hifz/

## Functies

- **Vandaag:** de app opent met één startknop die je achter elkaar door je dag leidt: herhalen, nieuwe stof en lastige plekken. Stop je halverwege, dan ga je later verder waar je was.
- **Leeg reciteerscherm:** tijdens het reciteren en oefenen verdwijnen het menu en de uitleg. Met **Aa** kies je of de tekst zichtbaar is, hoe groot hij is, de vertaling en de tajweed-kleuren.
- **Meeluisteren** met de spraakherkenning van de browser (Chrome of Edge; op Android in Chrome).
- **Proef: Tarteel-model op je eigen apparaat.** Kies bij Herkenning het Koran-spraakmodel van Tarteel ([whisper-tiny-ar-quran](models/whisper-tiny-ar-quran-v2/README.md), Apache-2.0, ongeveer 65 MB). Het draait in je browser en je stem verlaat je apparaat niet. In plaats van vrij te raden wat je zei, **controleert** het per stukje welke van de verwachte woorden erin zitten (zie hieronder).
- **Tekst tonen of verbergen:** zichtbaar, alleen het eerste woord, of helemaal verborgen.
- **Oefenen per mushaf-pagina:** de Madani-mushaf (604 pagina's, 15 regels) met dezelfde regelindeling als op papier, surah-koppen en bismillah, ook als een pagina meerdere surahs bevat. Herhalen in het dagplan gaat dan per pagina. Regelindeling: [quran.com API](https://api.quran.com).
- **Stap voor stap leren:** luisteren, meelezen, met hints, uit het hoofd, en daarna de ayat aan elkaar.
- **Herhaalschema:** de app plant zelf wanneer je een ayah herhaalt. Foutloze ayat komen steeds later terug. Bij fouten telt welk deel van de ayah misging: een paar missers in een lange ayah verkorten de pauze, en alleen als meer dan een derde misging begin je opnieuw bij 1 dag.
- **Dagplan:** nieuw leren (een aantal ayat, of ¼, ½ of 1 mushaf-pagina per dag), recent geleerd herhalen en oude stof herhalen.
- **Hulp bij achterstand:** staan er meer herhalingen open dan je maximum per dag (standaard 30 ayat, aan te passen bij Instellingen), dan kiest de app de zwakste eerst, verdeelt hij de rest over de volgende dagen en wacht nieuwe stof tot je bij bent.
- **Audio** van Alafasy, Al-Husary, Al-Minshawi en Maher Al-Muaiqly, met herhalen en snelheid.
- **FastConformer-model (standaard).** Koran-spraakmodel ([fastconformer-quran-ar](models/fastconformer-quran-v2/README.md), CC BY 4.0, ongeveer 100 MB, eenmalig te downloaden). Het schrijft uit wat je zegt, ook bij gewone stemmen, en koppelt elk stukje geluid aan een moment. Daardoor vult het geen woorden aan die je niet zei. Het hoort telkens de hele zin sinds je laatste lange pauze. Met WebGPU rekent het op de grafische kaart: ongeveer 0,5 s voor een ayah van 6 s op een computer.
- **Proef: Tilawa-model.** Kies bij Instellingen > Herkenning voor [Tilawa v6](models/tilawa-v6/README.md) (MIT, ongeveer 42 MB, eenmalig te downloaden). Het luistert doorlopend mee en kleurt elk woord terwijl je reciteert; een fout wordt soms pas een paar woorden later rood. FastConformer blijft de standaard, omdat dat in onze tests meer fouten vond. Alles draait op je eigen apparaat; het deel van Tilawa dat gebruikscijfers verstuurt, zit niet in de app.
- **Woordvenster:** tik op een woord (als je niet reciteert). Je ziet dan de uitspraak, de Engelse betekenis (quran.com), de grondvorm en de **wortel**, plus andere woorden uit dezelfde wortel met hun betekenis en een ayah waarin ze voorkomen. Ook staat de Nederlandse vertaling van de ayah erbij en kun je het woord laten voorlezen. Wortels: [Quranic Arabic Corpus](data/README.md).
- **Mijn woorden:** bewaar woorden uit het woordvenster en overhoor ze als kaartjes (Arabisch → betekenis, wortel en verwante vormen), met hetzelfde herhaalschema als je ayat. Ze zitten ook in de back-up.
- **Zelf corrigeren:** tik tijdens het reciteren op een woord (of daarna via het woordvenster) om het goed of fout te rekenen (met Ongedaan maken); je herhaalschema wordt meteen bijgewerkt. Bij het FastConformer-model leert de app daarvan: tik je "goed" op een rood woord, dan keurt hij die uitspraak (zoals het model hem uitschrijft) voortaan goed; tik je "fout" op een groen woord, dan wordt dat woord daarna strenger beoordeeld. Wat de app leerde, zie en wis je bij Herkenning onder "Bekijken". Bij het Tarteel-model past de app de drempel voorzichtig aan je correcties aan.
- **Mutashabihat:** een ≈ bij ayat die (bijna) gelijk zijn aan een ayah elders, en een melding als je tijdens het reciteren afdwaalt naar zo'n gelijkende ayah.
- **Overzicht:** kalender van je oefendagen, voortgang per juz, surah en pagina (sterk, geleerd, zwak) en een prognose wanneer je klaar bent.
- **Nederlandse vertaling:** tik op **Aa** en kies Siregar, Leemhuis of Keyzer. De betekenis staat onder elke ayah (bij een mushaf-pagina onderaan) en blijft zichtbaar als de tekst verborgen is.
- **Tajweed-kleuren:** zet ze aan onder **Aa**; "Wat betekenen de kleuren?" legt elke kleur uit (madd, ghunnah, qalqalah, ikhfa', idgham, iqlab, stille letters). Bij verborgen tekst blijven ze verborgen.
- **Synchroniseren** tussen telefoon en laptop via Supabase: log bij Instellingen (het tandwiel) onder "Synchroniseren" in met e-mail en wachtwoord. Ayat, herhaalschema, Mijn woorden, plan, dagdoel en wat de herkenning leerde blijven gelijk; dagtellingen worden per apparaat bijgehouden en opgeteld. De tabel en beveiliging staan in [supabase/hifz_sync.sql](supabase/hifz_sync.sql).
- **Koran:** zoek een surah, zie hoe goed je hem kent en kies wat je wilt doen: lezen, luisteren, leren, opzeggen of overhoren. Ook per juz, per mushaf-pagina of een eigen stuk.
- **Voortgang:** streak met een vuurtje dat brandt zodra je vandaag geoefend hebt, een automatisch dagdoel (nieuwe ayat volgens je plan + wat er te herhalen is), de tijd die je in de app besteedt, je voortgang over de hele Koran, per juz en per surah, en 24 prestaties om te behalen.
- **Overhoren:** de app laat het begin van een ayah horen die je kent (zwakke en te herhalen ayat vaker) en jij reciteert verder tot het eind van de volgende ayah. 5 vragen per ronde; telt mee voor je herhaalschema.
- **Lastige plekken:** de app onthoudt bij welke woorden je haperde (fout, hint of gespiekt met verborgen tekst). Ze krijgen een rode streep in de tekst, en met "Lastige plekken" oefen je alleen het stukje eromheen. Zeg je een woord een paar keer goed, dan verdwijnt de streep.
- **Gelijkende ayat oefenen:** paren mutashabihat uit wat je kent, met de verschillende woorden geel gemarkeerd. Bij het oefenen zie je de ayah ervoor en reciteer je de juiste variant uit je hoofd.
- **Back-up** van je voortgang als bestand, om veilig te bewaren of over te zetten naar een ander apparaat.

## Hoe het Tarteel-model je recitatie controleert

1. De app knipt je opname bij pauzes in stukjes.
2. Per stukje krijgt het model de woorden die je volgens de mushaf nu zou moeten zeggen, in de schrijfwijze waarop het getraind is (de "simple"-tekst, woord voor woord gekoppeld aan de Uthmani-tekst die je ziet).
3. In één rekenstap geeft het model per woord hoe goed het bij de opname past, en dezelfde score tegen stilte (wat het model alleen uit het hoofd kent, scoort daar ook hoog).
4. Daaruit volgt tot welk woord je kwam, welke woorden fout of overgeslagen zijn, en of je een hele ayah hebt overgeslagen.

Getest op recitaties van gewone (niet-Arabischtalige) reciteurs uit de [RetaSy-dataset](https://huggingface.co/datasets/RetaSy/quranic_audio_dataset): bij 20 goed gereciteerde ayat die niet zijn gebruikt om af te stellen, werden 70 van de 72 woorden goed gerekend en het eindpunt elke keer juist gevonden. Vrij herkennen met hetzelfde model gaf bij zulke stemmen 53–81% woordfouten.

## Op je telefoon

Open de link in Chrome op Android en kies in het menu **Toevoegen aan startscherm** (of **App installeren**). Op een iPhone: open de link in Safari, tik op Delen en kies **Zet op beginscherm**.

Je voortgang wordt per apparaat in de browser bewaard. Gebruik **Back-up → Downloaden** op het ene apparaat en **Terugzetten** op het andere om je voortgang mee te nemen.

## Bronnen

- Koran-tekst (Uthmani) en tajweed-markering (editie quran-tajweed): [api.alquran.cloud](https://alquran.cloud/api)
- Recitaties: [cdn.islamic.network](https://islamic.network)
- Spraakherkenning: de Web Speech API van de browser (Google bij Chrome, Microsoft bij Edge). Je stem wordt daarvoor naar die dienst gestuurd.
