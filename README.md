# Demo Fit

Dziennik posiłków na własnym serwerze: kalorie i makro na tle celu, wyszukiwarka produktów, skaner kodów kreskowych,
PWA działająca offline, wiele kont z rejestracją na zaproszenia. Część zestawu **Demo Fit + Demo Gym**
(wdrożenie: [demo-stack](https://github.com/Kacper-Murawski/demo-stack)).

> Demo Fit to zmodyfikowana wersja [OpenFIT](https://github.com/zaxerrrr-dot/OPENFIT) (AGPL-3.0), rozwijana
> niezależnie. „Demo” to neutralny branding testowy, podmieniany pod klienta – zob. *Branding* niżej.

## Szybki start

Potrzebne: Docker z wtyczką compose i – poza localhostem – odwrotne proxy z TLS (np. Caddy).

```bash
git clone https://github.com/Kacper-Murawski/demo-fit.git && cd demo-fit
cp .env.example .env && chmod 600 .env          # ustaw FIT_ORIGINS / FIT_RP_ID / FIT_PUBLIC_URL
sudo mkdir -p /var/lib/openfit/{dane,zrodla,tmp} && sudo chown -R 1000:1000 /var/lib/openfit
docker compose up -d --build                    # → http://127.0.0.1:18795/fit/
```

Pierwsze konto (właściciel + administrator): `tools/zaloz-konto.sh <nazwa>` albo chwilowo `FIRST_USER_WEB=1`.
Bazy produktów (USDA, CIQUAL, Open Food Facts): [docs/ZRODLA-DANYCH.md](docs/ZRODLA-DANYCH.md).

## Różnice względem OpenFIT

| | |
|---|---|
| Język | polski domyślnie dla wszystkich (angielski do wyboru w ustawieniach) |
| Hasło | minimum 10 znaków |
| Klucze dostępu | `FIT_PASSKEYS=0` wyłącza rejestrację, logowanie i dodawanie passkeyów |
| Dokumenty | `LEGAL_TERMS_URL`, `LEGAL_PRIVACY_URL` – linki do regulaminu i polityki prywatności przy rejestracji (z `LEGAL=on`) |
| Kod źródłowy | link w aplikacji (*Więcej*, na dole) – wymóg AGPL dla usługi udostępnianej przez sieć |

## Branding

| Co | Gdzie |
|---|---|
| Nazwa, opis, adres kodu źródłowego | `frontend/app.config.json`, `api/config/app.json` |
| Kolor akcentu | `frontend/src/index.css` (`--acc…` w dwóch motywach, `.hc-h`) |
| Logo | `frontend/src/components/Brand.jsx` |
| Ikony PWA | `bash frontend/scripts/ikony.sh` (zmienna `KOLOR`) |

## Konfiguracja

Wszystkie zmienne opisuje [`.env.example`](.env.example). Architektura: [docs/ARCHITEKTURA.md](docs/ARCHITEKTURA.md).

## Licencja

GNU AGPL v3.0 – [LICENSE](LICENSE). Jeśli udostępniasz zmodyfikowaną wersję innym (także przez sieć), musisz
udostępnić im jej kod źródłowy. Autorzy, dane i biblioteki innych osób: [NOTICE.md](NOTICE.md).
Dane o produktach: Open Food Facts (ODbL), USDA FoodData Central (CC0), CIQUAL (Licence Ouverte 2.0).
