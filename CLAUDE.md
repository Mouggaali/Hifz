# Hifz-trainer

Web-app om de Koran te memoriseren: je reciteert uit je hoofd, de app luistert mee en plant herhalingen.
Online: https://mouggaali.github.io/Hifz/. De map heet `Quran leren`, de repository `Hifz`.
Gesprekken en alle teksten in de app zijn **Nederlands**. Alle functies staan in [README.md](README.md).

**De repository is openbaar en alles op `main` staat meteen online**, zonder tests ertussen. Push dus alleen als de
gebruiker erom vraagt, en zet nooit persoonlijke gegevens, lokale paden of geluidsopnames in git.

## Techniek
Gewone HTML, CSS en JavaScript. **Geen build-stap, geen npm en geen testmap.** Lokaal bekijken:
```bash
python -m http.server 8790 --bind 127.0.0.1
```
| Bestand | Inhoud |
|---|---|
| `app.js` | Bijna de hele app (± 4.500 regels). Zoek op de koppen: `grep -n "/\* -----" app.js` |
| `index.html`, `style.css` | Schermen en vormgeving |
| `fc-worker.js`, `fc-core.js` | Standaard spraakmodel (FastConformer) |
| `asr-worker.js`, `verify-core.js` | Tweede spraakmodel (Tarteel, proef) |
| `sw.js` | Offline gebruik, en de headers die snelle spraakherkenning mogelijk maken |
| `data/`, `models/` | Woordwortels en spraakmodellen (groot; niet openen of herschrijven) |
| `supabase/hifz_sync.sql` | Tabel en beveiliging voor synchroniseren |

Lees niet heel `app.js`: zoek de sectie die je nodig hebt.

## Bij elke wijziging aan app-bestanden
1. Verhoog `VERSION` in `sw.js` met 1, bijvoorbeeld van `hifz-v50` naar `hifz-v51`.
2. Is er een nieuw bestand bij gekomen, zet het dan in `SHELL` in `sw.js`.
3. Zet het versienummer in de commitboodschap, zoals "Reciteur toegevoegd (v46)".
4. Verandert er iets wat de gebruiker ziet, werk dan `README.md` bij.

## Voortgang nooit breken
- Alles staat in `localStorage` met sleutels die beginnen met `hifz:`; `hifz:progress` is het belangrijkst.
- Lezen en schrijven gaat via `store` in `app.js`, niet rechtstreeks via `localStorage`.
- Verandert het formaat, dan moeten oude gegevens, een oude back-up en de synchronisatie blijven werken
  (secties "Back-up" en "Synchroniseren" in `app.js`).
- De Supabase-sleutel in `app.js` is een publieke sleutel en mag daar staan: elke gebruiker ziet alleen zijn eigen rij.
  Een geheime sleutel (`service_role`) mag nooit in de code.

## Inhoud
- **Verander nooit Korantekst, vertaling of tajweed met de hand** en verzin geen betekenis of wortel. De teksten komen
  uit de bronnen in de README. Zeg het als je iets niet zeker weet.
- Arabisch staat altijd in een element met `lang="ar"` en `dir="rtl"`.
- Tekst vergelijken gaat via `norm()` in `app.js`.
- Reciteren gebeurt op een leeg scherm: zet daar geen extra knoppen of uitleg bij.

## Klaar betekent
Bekeken op computer- en telefoonbreedte (375 px), met een lege console en behouden voortgang na herladen. De microfoon en
de spraakherkenning kan Claude niet zelf testen: zeg dat erbij en vraag de gebruiker om te proberen.
