/* Narzędzia łącznika MCP (agent M) – to, co Claude / ChatGPT może zrobić w OpenFIT konta, które się połączyło.
 *
 * Zasady:
 *  - KAŻDY odczyt i zapis jest kluczowany `user.id` konta z tokenu (dane innych kont nie wychodzą – test izolacji);
 *  - kalorie i makro liczy FIT z bazy (na100 × gramy, jak asystent agenta F), nie model;
 *  - produkt jest dla modelu znacznikiem `ref` (bez id/EAN źródła), ważnym 48 h i tylko dla tego konta;
 *  - do modelu z rekordu produktu idą wyłącznie: nazwa, marka, nazwa bazy, jednostka, wartości odżywcze, porcje
 *    (lista dozwolonych pól – kopiowanie pole po polu, nic „przy okazji”);
 *  - rekordy własnych źródeł (adapterów): jak w asystencie – domyślnie tak, FIT_AI_ADAPTERS=0 wyłącza
 *    (wtedy źródła-adaptery nie trafiają do łącznika);
 *  - zapisy idą przez `collections.put` – ta sama walidacja i synchronizacja co z aplikacji.
 * Logi: nic z argumentów ani wyników (żadnych nazw produktów, dat, ilości). */
import { APP_NAME } from '../lib/app.js';
import crypto from 'node:crypto';
import { searchAll, barcodeAll } from '../sources/registry.js';
import { normalizeEan, normalizeName } from '../sources/normalize.js';
import { warsawDay, LimitError } from './limits.js';

export const MEALS = ['sniadanie', 'drugie_sniadanie', 'obiad', 'podwieczorek', 'kolacja', 'przekaska'];
export const UNITS = ['g', 'ml', 'szt', 'porcja'];
export const NUTRIENTS = ['kcal', 'bialko', 'tluszcz', 'wegle', 'blonnik', 'cukry', 'nasycone', 'sol'];
const BASIC = ['kcal', 'bialko', 'tluszcz', 'wegle'];
const REF_TTL_MS = 48 * 3600e3;
const MAX_GRAMS = 5000;
// Granice jak w interfejsie aplikacji (API ich nie pilnuje): Recipes.jsx, Goals.jsx, components/weight.jsx.
const MAX_NAZWA_PRZEPISU = 120, MAX_PORCJI = 50, MAX_SKLADNIKOW = 100;
const CEL_MAX = { kcal: 20000, bialko: 2000, tluszcz: 2000, wegle: 2000 };
const WAGA_KG = [20, 400];
const POMIARY_MAX = 200;
const HISTORIA_DNI = 90;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const ENTRY_ID = /^[A-Za-z0-9_-]{1,64}$/;

const r0 = v => Math.round(v);
const r1 = v => Math.round(v * 10) / 10;
const num = v => typeof v === 'number' && Number.isFinite(v);
const isoDay = v => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const str = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n) : '');

/** na100 × gramy → migawka wpisu (nutrients.schema.json; null zostaje null). Jak nutrientsFor w asystencie F. */
export function nutrientsFor(na100, grams) {
  const f = grams / 100, out = {};
  for (const k of NUTRIENTS) {
    const v = na100 ? na100[k] : undefined;
    if (v === undefined && !BASIC.includes(k)) continue;
    out[k] = num(v) ? (k === 'kcal' ? r0(v * f) : r1(v * f)) : null;
  }
  return out;
}
const sumInto = (acc, w) => { for (const k of BASIC) acc[k] = k === 'kcal' ? acc[k] + (w?.[k] || 0) : r1(acc[k] + (w?.[k] || 0)); return acc; };
const zero = () => ({ kcal: 0, bialko: 0, tluszcz: 0, wegle: 0 });
const na100Out = (n, all = false) => { const o = {}; for (const k of all ? NUTRIENTS : BASIC) if (n && (n[k] !== undefined || BASIC.includes(k))) o[k] = num(n?.[k]) ? r1(n[k]) : null; return o; };
const portionsOut = (p, max) => (Array.isArray(p) ? p : []).filter(x => x && num(x.g) && x.g > 0).slice(0, max).map(x => ({ nazwa: str(x.nazwa, 60), g: r1(x.g) }));

/* ------------------------------------------------------------------ opisy narzędzi ---- */
const DATA_SCHEMA = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const GRAMY_SCHEMA = { type: 'number', exclusiveMinimum: 0, maximum: MAX_GRAMS, description: 'Masa składnika w całym przepisie, w g (ml).' };
const POTWIERDZ = 'Gdy coś jest niejasne (który z kilku podobnych produktów, ile gramów ma „porcja”, „talerz”, „trochę”, ' +
  'jaki posiłek albo dzień), NAJPIERW zapytaj użytkownika i dopiero potem zapisuj. Przy jasnym opisie („100 g piersi z kurczaka ' +
  'na obiad”) zapisz od razu i pokaż, co zapisano.';
const NA100_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['kcal', 'bialko', 'tluszcz', 'wegle'],
  properties: Object.fromEntries(NUTRIENTS.map(k => [k, { type: 'number', minimum: 0, description: k === 'kcal' ? 'kcal na 100 g/ml' : `${k} g na 100 g/ml` }]))
};

export const TOOL_DEFS = [
  {
    name: 'szukaj_produktu', scope: 'fit:read',
    title: 'Szukaj produktu w bazie ' + APP_NAME,
    description: 'Szuka produktu w bazie ' + APP_NAME + ' (bazy produktów aplikacji, własne produkty użytkownika). Podaj krótką frazę po ' +
      'polsku („piers z kurczaka”, „ziemniaki gotowane”, „jogurt naturalny piatnica”) ALBO kod kreskowy (EAN/UPC z opakowania). ' +
      'Zwraca kilka najlepszych wyników: ref (znacznik do dodaj_wpisy i szczegoly_produktu), nazwę, markę, bazę, wartości na 100 g i porcje. ' +
      'Wyszukuj osobno każdy produkt z opisu posiłku. Wyników jest najwyżej kilka i nie ma kolejnych stron – gdy nic nie pasuje, ' +
      'spróbuj innego, krótszego sformułowania albo zapytaj użytkownika. Nie licz kalorii sam – policzy je ' + APP_NAME + '.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        zapytanie: { type: 'string', maxLength: 80, description: 'Krótka fraza: rzeczownik + najważniejszy przymiotnik/marka.' },
        kod_kreskowy: { type: 'string', maxLength: 20, description: 'Kod kreskowy EAN-8/EAN-13/UPC-A (same cyfry).' },
        limit: { type: 'integer', minimum: 1, maximum: 8, description: 'Ile wyników (domyślnie 5, najwyżej 8).' }
      }
    }
  },
  {
    name: 'szczegoly_produktu', scope: 'fit:read',
    title: 'Szczegóły produktu',
    description: 'Pełne wartości odżywcze (także błonnik, cukry, kwasy nasycone, sól) i wszystkie porcje produktu o podanym ref ' +
      '(z szukaj_produktu, moje_produkty albo moje_przepisy tej rozmowy). Dla przepisu także liczba porcji i ponumerowane składniki ' +
      '(nr do edytuj_przepis).',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', additionalProperties: false, required: ['ref'], properties: { ref: { type: 'string', maxLength: 40 } } }
  },
  {
    name: 'dodaj_wpisy', scope: 'fit:write',
    title: 'Dodaj wpisy do dziennika',
    description: 'Zapisuje zjedzone produkty w dzienniku ' + APP_NAME + ' użytkownika. Każda pozycja: ref produktu (z szukaj_produktu / ' +
      'moje_produkty / moje_przepisy) i ilość: gramy/ml albo liczba sztuk/porcji (wtedy podaj nazwę porcji z wyników, np. „kromka”, ' +
      'albo pole gramy, gdy użytkownik zna wagę). ' + APP_NAME + ' sam przelicza kcal i makro z bazy i zwraca, co zapisał, wraz z sumą dnia. ' +
      POTWIERDZ + ' Możesz najpierw wywołać z tylko_podglad: true, żeby pokazać użytkownikowi wyliczenie przed zapisem.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['posilek', 'pozycje'],
      properties: {
        data: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Dzień RRRR-MM-DD; domyślnie dziś (czas polski).' },
        posilek: { type: 'string', enum: MEALS, description: 'Posiłek. Gdy użytkownik go nie nazwał, a nie wynika z pory dnia – zapytaj.' },
        pozycje: {
          type: 'array', minItems: 1, maxItems: 25,
          items: {
            type: 'object', additionalProperties: false, required: ['ref', 'ilosc', 'jednostka'],
            properties: {
              ref: { type: 'string', maxLength: 40 },
              ilosc: { type: 'number', exclusiveMinimum: 0, description: 'Liczba gramów/ml albo sztuk/porcji.' },
              jednostka: { type: 'string', enum: UNITS, description: 'g, ml, szt (sztuka) albo porcja.' },
              porcja: { type: 'string', maxLength: 60, description: 'Przy szt/porcja: nazwa porcji z wyników (np. „kromka”, „sztuka”).' },
              gramy: { type: 'number', exclusiveMinimum: 0, description: 'Przy szt/porcja: łączna masa w g, gdy użytkownik ją podał.' }
            }
          }
        },
        tylko_podglad: { type: 'boolean', description: 'true = tylko policz i pokaż, nic nie zapisuj.' }
      }
    }
  },
  {
    name: 'podsumowanie_dnia', scope: 'fit:read',
    title: 'Podsumowanie dnia',
    description: 'Wpisy dziennika z jednego dnia (z id do popraw_wpis/usun_wpis), sumy kcal, białka, tłuszczu i węglowodanów, ' +
      'dzienny cel użytkownika i ile zostało do celu. Wartości policzone przez ' + APP_NAME + '.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', additionalProperties: false, properties: { data: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'RRRR-MM-DD; domyślnie dziś.' } } }
  },
  {
    name: 'popraw_wpis', scope: 'fit:write',
    title: 'Popraw wpis',
    description: 'Zmienia ilość, posiłek albo dzień istniejącego wpisu (id z podsumowanie_dnia lub dodaj_wpisy). Kalorie przelicza ' +
      APP_NAME + ' z wartości zapisanych we wpisie. Upewnij się, że poprawiasz właściwy wpis – przy wątpliwości zapytaj.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: {
        id: { type: 'string', maxLength: 64 },
        ilosc: { type: 'number', exclusiveMinimum: 0 },
        jednostka: { type: 'string', enum: UNITS },
        gramy: { type: 'number', exclusiveMinimum: 0, description: 'Nowa łączna masa w g (przy szt/porcja).' },
        posilek: { type: 'string', enum: MEALS },
        data: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }
      }
    }
  },
  {
    name: 'usun_wpis', scope: 'fit:write',
    title: 'Usuń wpis',
    description: 'Usuwa wpis z dziennika (id z podsumowanie_dnia lub dodaj_wpisy). Usuwaj tylko to, o co użytkownik wyraźnie prosi; ' +
      'przy kilku pasujących wpisach zapytaj, który.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', maxLength: 64 } } }
  },
  {
    name: 'moje_produkty', scope: 'fit:read',
    title: 'Moje produkty',
    description: 'Własne produkty użytkownika zapisane w ' + APP_NAME + ' (z ref do dodaj_wpisy). Opcjonalnie filtr po nazwie.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', additionalProperties: false, properties: { szukaj: { type: 'string', maxLength: 80 } } }
  },
  {
    name: 'moje_przepisy', scope: 'fit:read',
    title: 'Moje przepisy',
    description: 'Przepisy użytkownika z ' + APP_NAME + ': nazwa, liczba porcji, kcal i makro na porcję, ref do dodaj_wpisy ' +
      '(jednostka „porcja”, ilość = liczba porcji). Opcjonalnie filtr po nazwie.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', additionalProperties: false, properties: { szukaj: { type: 'string', maxLength: 80 } } }
  },
  {
    name: 'dodaj_wlasny_produkt', scope: 'fit:write',
    title: 'Dodaj własny produkt',
    description: 'Zapisuje nowy własny produkt użytkownika (gdy w bazie go nie ma), z wartościami na 100 g/ml przepisanymi Z ETYKIETY ' +
      'lub podanymi przez użytkownika – nie zgaduj wartości; jeśli ich nie masz, zapytaj. Pokaż użytkownikowi wartości przed zapisem. ' +
      'Zwraca ref do dodaj_wpisy.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['nazwa', 'na100'],
      properties: {
        nazwa: { type: 'string', minLength: 1, maxLength: 200 },
        marka: { type: 'string', maxLength: 120 },
        jednostka: { type: 'string', enum: ['g', 'ml'] },
        na100: NA100_SCHEMA,
        porcje: { type: 'array', maxItems: 10, items: { type: 'object', additionalProperties: false, required: ['nazwa', 'g'], properties: { nazwa: { type: 'string', maxLength: 60 }, g: { type: 'number', exclusiveMinimum: 0 } } } },
        kod_kreskowy: { type: 'string', maxLength: 20 }
      }
    }
  },
  {
    name: 'dodaj_przepis', scope: 'fit:write',
    title: 'Dodaj przepis',
    description: 'Zapisuje nowy przepis użytkownika: nazwa, na ile porcji jest całość i składniki (ref z szukaj_produktu / moje_produkty / ' +
      'moje_przepisy + gramy w CAŁYM przepisie, nie w porcji). Kcal i makro liczy ' + APP_NAME + ' z bazy. Gdy nie znasz gramatury ' +
      'składnika albo liczby porcji – zapytaj. Zwraca ref do dodaj_wpisy (jednostka „porcja”). Przepis nie trafia sam do dziennika.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['nazwa', 'porcje', 'skladniki'],
      properties: {
        nazwa: { type: 'string', minLength: 1, maxLength: MAX_NAZWA_PRZEPISU },
        porcje: { type: 'integer', minimum: 1, maximum: MAX_PORCJI, description: 'Na ile porcji jest cały przepis.' },
        skladniki: {
          type: 'array', minItems: 1, maxItems: MAX_SKLADNIKOW,
          items: { type: 'object', additionalProperties: false, required: ['ref', 'gramy'], properties: { ref: { type: 'string', maxLength: 40 }, gramy: GRAMY_SCHEMA } }
        }
      }
    }
  },
  {
    name: 'edytuj_przepis', scope: 'fit:write',
    title: 'Edytuj przepis',
    description: 'Zmienia przepis o podanym ref (z moje_przepisy albo dodaj_przepis). Podaj tylko to, co się zmienia. Pole skladniki to PEŁNA ' +
      'nowa lista: składnik już zapisany podaj przez nr (ze szczegoly_produktu tego przepisu; bez pola gramy zostaje dotychczasowa masa), ' +
      'nowy przez ref + gramy; pominięte składniki znikają z przepisu. Wcześniejsze wpisy w dzienniku się nie zmieniają.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['ref'],
      properties: {
        ref: { type: 'string', maxLength: 40 },
        nazwa: { type: 'string', minLength: 1, maxLength: MAX_NAZWA_PRZEPISU },
        porcje: { type: 'integer', minimum: 1, maximum: MAX_PORCJI },
        skladniki: {
          type: 'array', minItems: 1, maxItems: MAX_SKLADNIKOW,
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              nr: { type: 'integer', minimum: 1, description: 'Numer obecnego składnika (zamiast ref).' },
              ref: { type: 'string', maxLength: 40, description: 'Nowy składnik (zamiast nr).' },
              gramy: GRAMY_SCHEMA
            }
          }
        }
      }
    }
  },
  {
    name: 'usun_przepis', scope: 'fit:write',
    title: 'Usuń przepis',
    description: 'Trwale usuwa przepis użytkownika (ref z moje_przepisy) – nie da się tego cofnąć. Usuwaj tylko to, o co użytkownik wyraźnie ' +
      'prosi; przy kilku podobnych przepisach zapytaj, który. Wpisy w dzienniku zrobione z tego przepisu zostają.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', additionalProperties: false, required: ['ref'], properties: { ref: { type: 'string', maxLength: 40 } } }
  },
  {
    name: 'ustaw_cel', scope: 'fit:write',
    title: 'Ustaw cel dzienny',
    description: 'Ustawia podstawowy dzienny cel użytkownika: kcal oraz białko, tłuszcz i węglowodany w gramach. Niepodane pola zostają bez ' +
      'zmian. Zapisuj wartości podane albo potwierdzone przez użytkownika – nie wymyślaj ich sam. Gdy makro nie sumuje się do kcal, ' +
      'odpowiedź to powie: przekaż to użytkownikowi. Osobnego celu na dni treningowe to narzędzie nie zmienia.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, minProperties: 1,
      properties: Object.fromEntries(BASIC.map(k => [k, { type: 'number', minimum: k === 'kcal' ? 1 : 0, maximum: CEL_MAX[k], description: k === 'kcal' ? 'kcal na dzień' : `${k} – g na dzień` }]))
    }
  },
  {
    name: 'dodaj_wage', scope: 'fit:write',
    title: 'Dodaj pomiar wagi',
    description: 'Zapisuje nowy pomiar masy ciała użytkownika w kg (z dokładnością do 0,1). Każde wywołanie dodaje osobny pomiar; pomyłkę ' +
      'użytkownik poprawi w aplikacji.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['kg'],
      properties: {
        kg: { type: 'number', minimum: WAGA_KG[0], maximum: WAGA_KG[1] },
        data: { ...DATA_SCHEMA, description: 'Dzień pomiaru RRRR-MM-DD, nie z przyszłości; domyślnie dziś (czas polski).' }
      }
    }
  },
  {
    name: 'historia_wagi', scope: 'fit:read',
    title: 'Historia wagi',
    description: `Pomiary masy ciała użytkownika z podanego okresu (domyślnie ostatnie ${HISTORIA_DNI} dni), od najnowszego, oraz zmiana między ` +
      'pierwszym a ostatnim pomiarem.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { od: { ...DATA_SCHEMA, description: 'Od dnia RRRR-MM-DD.' }, do: { ...DATA_SCHEMA, description: 'Do dnia RRRR-MM-DD; domyślnie dziś.' } }
    }
  }
];

export const INSTRUCTIONS = [
  APP_NAME + ' – dziennik żywienia użytkownika. Typowy przebieg dla „zjadłem 100 g kurczaka i 200 g ziemniaków na obiad”:',
  '1) szukaj_produktu osobno dla każdego produktu; 2) wybierz najlepiej pasujący wynik (przy kilku podobnych lub braku – zapytaj);',
  '3) dodaj_wpisy z ref, ilością i posiłkiem; 4) pokaż użytkownikowi, co zapisano, i sumę dnia z odpowiedzi.',
  'Kalorie i makro zawsze bierz z odpowiedzi narzędzi – nie licz ich sam. Pytaj o potwierdzenie przy niejasnościach',
  '(gramatura „porcji”, który produkt, jaki posiłek/dzień). Bez daty narzędzia używają dzisiejszego dnia w Polsce.',
  'Przepisy: składniki najpierw znajdź przez szukaj_produktu, potem dodaj_przepis; przed edytuj_przepis obejrzyj składniki w szczegoly_produktu.',
  'Wyników wyszukiwania jest najwyżej kilka na zapytanie i obowiązują dzienne limity – nie przeglądaj bazy hurtowo.'
].join(' ');

/* ------------------------------------------------------------------ wykonanie ---- */
class ToolError extends Error {}
const fail = m => { throw new ToolError(m); };

/**
 * @param {object} o
 * @param {object} o.db, o.registry, o.collections
 * @param {object} o.limits  createLimits(...)
 * @param {object} [o.env]
 */
export function createTools({ db, registry, wyszukiwarka = null, collections, limits, now = Date.now, env = process.env }) {
  const q = {
    refGet: db.prepare('SELECT * FROM mcp_refs WHERE user_id = ? AND ref = ?'),
    refFind: db.prepare('SELECT ref FROM mcp_refs WHERE user_id = ? AND day = ? AND src = ? AND product_id = ?'),
    refAdd: db.prepare('INSERT INTO mcp_refs (user_id, ref, src, product_id, day, created) VALUES (?, ?, ?, ?, ?, ?)'),
    refOld: db.prepare('DELETE FROM mcp_refs WHERE created < ?'),
    entry: db.prepare('SELECT data, _ts, deleted FROM entries WHERE user_id = ? AND id = ?'),
    recipe: db.prepare('SELECT data FROM recipes WHERE user_id = ? AND id = ? AND deleted = 0'),
    recipes: db.prepare('SELECT data FROM recipes WHERE user_id = ? AND deleted = 0 ORDER BY _ts DESC'),
    target: db.prepare('SELECT data, _ts, deleted FROM targets WHERE user_id = ? AND id = ?'),
    customs: db.prepare('SELECT data, name_norm FROM custom_products WHERE user_id = ? AND deleted = 0 ORDER BY _ts DESC')
  };
  const adaptersToAI = String(env.FIT_AI_ADAPTERS ?? '1') !== '0';
  const today = () => warsawDay(now());
  const viewer = user => ({ id: user.id, owner: !!user.owner, admin: !!user.admin });
  let lastSweep = 0;

  /** Źródła dozwolone dla łącznika (bez adapterów, gdy FIT_AI_ADAPTERS=0). */
  async function allowedSources(user) {
    const list = await registry.list(viewer(user));
    const ok = new Map();
    for (const s of list) if (adaptersToAI || s.rodzaj !== 'adapter') ok.set(s.id, s);
    return ok;
  }

  /** Znacznik dla (konto, rekord). Nowy rekord wspólnej bazy liczy się do dziennego limitu; null = limit wyczerpany. */
  function refFor(user, src, productId, budget) {
    const d = today();
    const hit = q.refFind.get(user.id, d, src, String(productId));
    if (hit) return hit.ref;
    const shared = src !== 'wlasne' && src !== 'przepis';
    if (shared) { if (budget.left <= 0) return null; budget.left--; }
    if (now() - lastSweep > 3600e3) { lastSweep = now(); q.refOld.run(now() - REF_TTL_MS); }
    const ref = 'p' + crypto.randomBytes(6).toString('base64url');
    q.refAdd.run(user.id, ref, src, String(productId), d, now());
    return ref;
  }

  /** ref → { src, rec } (rekord produktu albo przepisu) tego konta. */
  async function resolve(user, ref) {
    const row = typeof ref === 'string' && q.refGet.get(user.id, ref);
    if (!row || now() - row.created > REF_TTL_MS) fail(`Nieznany albo nieaktualny ref „${str(ref, 40)}” – wyszukaj produkt ponownie (szukaj_produktu).`);
    if (row.src === 'przepis') {
      const r = q.recipe.get(user.id, row.product_id);
      if (!r) fail('Ten przepis już nie istnieje.');
      return { src: 'przepis', rec: recipeProduct(JSON.parse(r.data)) };
    }
    const sources = await allowedSources(user);
    const s = sources.get(row.src);
    let rec = s && s.get(row.product_id, { userId: user.id, viewer: viewer(user) });
    if (!rec && wyszukiwarka && row.src === 'off-cache') rec = await wyszukiwarka.get(row.src, row.product_id, { viewer: viewer(user) });
    if (!rec) fail('Ten produkt nie jest już dostępny – wyszukaj go ponownie.');
    return { src: row.src, rec, sourceName: s?.nazwa || 'Open Food Facts' };
  }

  /** Przepis → produkt (na100 z sumy składników; porcja = masa gotowego / liczba porcji). */
  function recipeProduct(r) {
    const total = zero(); const full = {}; let grams = 0;
    for (const s of Array.isArray(r.skladniki) ? r.skladniki : []) {
      if (!num(s?.grams)) continue;
      grams += s.grams;
      const w = nutrientsFor(s.na100 || {}, s.grams);
      sumInto(total, w);
      for (const k of NUTRIENTS) if (num(w[k])) full[k] = (full[k] || 0) + w[k];
    }
    const mass = num(r.wagaGotowego) && r.wagaGotowego > 0 ? r.wagaGotowego : grams;
    const na100 = {};
    for (const k of NUTRIENTS) if (k in full || BASIC.includes(k)) na100[k] = mass > 0 ? r1(((full[k] || 0) / mass) * 100) : 0;
    const porcje = num(r.porcje) && r.porcje > 0 ? r.porcje : 1;
    return { src: 'przepis', id: r.id, nazwa: str(r.nazwa, 200), marka: null, jednostka: 'g', na100, porcje: [{ nazwa: 'porcja', g: r1(mass / porcje) }], _porcje: porcje };
  }

  /** Rekord → to, co widzi model (lista dozwolonych pól). */
  const productOut = (ref, rec, sourceName, full = false) => {
    const o = { ref, nazwa: str(rec.nazwa, 200) };
    if (rec.marka) o.marka = str(rec.marka, 120);
    o.baza = rec.src === 'wlasne' ? 'moje produkty' : rec.src === 'przepis' ? 'moje przepisy' : str(sourceName || rec.src, 60);
    o.jednostka = rec.jednostka === 'ml' ? 'ml' : 'g';
    o.na100 = na100Out(rec.na100, full);
    const p = portionsOut(rec.porcje, full ? 20 : limits.limits.PORCJE_MAX);
    if (p.length) o.porcje = p;
    return o;
  };

  /* ---------- narzędzia ---------- */
  const tools = {
    async szukaj_produktu(user, a) {
      const zap = str(a.zapytanie, 80);
      const kod = a.kod_kreskowy != null ? String(a.kod_kreskowy) : '';
      if (!zap && !kod) fail('Podaj zapytanie albo kod_kreskowy.');
      if (zap && normalizeName(zap).replace(/\s/g, '').length < 2) fail('Zapytanie jest za krótkie – podaj nazwę produktu.');
      const ean = kod ? normalizeEan(kod) : null;
      if (kod && !ean) fail('Niepoprawny kod kreskowy (EAN-8, EAN-13 albo UPC-A).');
      limits.search(user.id);
      const max = limits.limits.WYNIKI_MAX;
      const n = Math.min(max, Math.max(1, Number.isInteger(a.limit) ? a.limit : limits.limits.WYNIKI_DOMYSLNIE));
      const sources = await allowedSources(user);
      let found;
      if (wyszukiwarka) {
        // Wyszukiwarka B (ranking, deduplikacja, szybki czytnik FTS; skan spoza bazy → pamięć OFF) – wyniki tylko
        // ze źródeł dozwolonych dla łącznika (bez adapterów przy FIT_AI_ADAPTERS=0).
        const ok = p => p && (sources.has(p.src) || p.src === 'off-cache');
        if (ean) {
          const p = await wyszukiwarka.byBarcode(ean, { viewer: viewer(user) });
          found = ok(p) ? [p] : [];
        } else {
          found = (await wyszukiwarka.search(zap, { limit: adaptersToAI ? n : n * 3, viewer: viewer(user) })).filter(ok);
        }
      } else if (ean) {
        const p = await barcodeAll({ list: async () => [...sources.values()] }, ean, { user: viewer(user) });
        found = p ? [p] : [];
      } else {
        found = await searchAll({ list: async () => [...sources.values()] }, zap, { limit: n, user: viewer(user) });
      }
      const budget = { left: limits.recordsLeft(user.id) };
      const wyniki = []; let uciete = false;
      for (const rec of found.slice(0, n)) {
        if (!rec?.na100 || !num(rec.na100.kcal)) continue;
        const ref = refFor(user, rec.src, rec.id, budget);
        if (!ref) { uciete = true; continue; }
        wyniki.push(productOut(ref, rec, sources.get(rec.src)?.nazwa));
      }
      const out = { wyniki };
      if (ean) out.kod_kreskowy = ean;
      if (!wyniki.length && !uciete) out.uwaga = ean ? 'Brak produktu z tym kodem. Zapytaj użytkownika o nazwę albo wartości z etykiety (dodaj_wlasny_produkt).' : 'Brak wyników – spróbuj krótszej frazy albo innego słowa.';
      if (uciete) out.uwaga = 'Dzienny limit różnych produktów z baz dla łącznika został wyczerpany – część wyników pominięto. Własne produkty i przepisy działają dalej; resztę można dodać w aplikacji ' + APP_NAME + '.';
      return out;
    },

    async szczegoly_produktu(user, a) {
      const { src, rec, sourceName } = await resolve(user, a.ref);
      const out = productOut(a.ref, rec, sourceName, true);
      if (src === 'przepis') Object.assign(out, { liczbaPorcji: rec._porcje, skladniki: ingredientsOut(currentRecipe(user, a.ref)) });
      return out;
    },

    async dodaj_wpisy(user, a) {
      const date = a.data ?? today();
      if (!ISO.test(String(date)) || Number.isNaN(Date.parse(date))) fail('Zła data – użyj RRRR-MM-DD.');
      if (!MEALS.includes(a.posilek)) fail(`Zły posiłek – jeden z: ${MEALS.join(', ')}.`);
      const items = Array.isArray(a.pozycje) ? a.pozycje : [];
      if (!items.length) fail('Brak pozycji.');
      if (items.length > limits.limits.POZYCJE_MAX) fail(`Najwyżej ${limits.limits.POZYCJE_MAX} pozycji naraz.`);
      const preview = a.tylko_podglad === true;
      if (!preview) limits.entries(user.id, items.length);
      const t = now();
      const records = [], out = [];
      for (const [i, it] of items.entries()) {
        const at = `Pozycja ${i + 1}`;
        if (!it || typeof it !== 'object') fail(`${at}: zły format.`);
        if (!num(it.ilosc) || it.ilosc <= 0) fail(`${at}: ilosc musi być liczbą > 0.`);
        if (!UNITS.includes(it.jednostka)) fail(`${at}: jednostka – g, ml, szt albo porcja.`);
        const { src, rec } = await resolve(user, it.ref);
        let grams, portion = null;
        if (it.jednostka === 'g' || it.jednostka === 'ml') grams = it.ilosc;
        else if (num(it.gramy) && it.gramy > 0) { grams = it.gramy; portion = str(it.porcja, 60) || (it.jednostka === 'szt' ? 'sztuka' : 'porcja'); }
        else {
          const ps = portionsOut(rec.porcje, 20);
          const want = normalizeName(it.porcja || '');
          const p = want ? ps.find(x => normalizeName(x.nazwa) === want) || ps.find(x => normalizeName(x.nazwa).startsWith(want))
            : ps.length === 1 ? ps[0] : null;
          if (!p) fail(`${at}: nie znam masy jednej ${it.jednostka === 'szt' ? 'sztuki' : 'porcji'} „${rec.nazwa}”` +
            (ps.length ? ` – porcje w bazie: ${ps.map(x => `${x.nazwa} (${x.g} g)`).join(', ')}; podaj porcja albo gramy.` : ' – zapytaj użytkownika o gramy i podaj pole gramy.'));
          grams = r1(p.g * it.ilosc); portion = p.nazwa;
        }
        if (!(grams > 0 && grams <= MAX_GRAMS)) fail(`${at}: masa poza zakresem 0–${MAX_GRAMS} g – sprawdź ilość z użytkownikiem.`);
        const na100 = nutrientsFor(rec.na100, 100);
        const wartosci = nutrientsFor(rec.na100, grams);
        const name = str(rec.marka ? `${rec.nazwa} (${rec.marka})` : rec.nazwa, 200) || 'Produkt';
        records.push({
          id: 'mcp-' + crypto.randomBytes(9).toString('base64url'), _ts: t + i, date, meal: a.posilek, src, productId: String(rec.id),
          name, qty: it.ilosc, unit: it.jednostka, portion, grams, na100, wartosci, note: null
        });
        out.push({ nazwa: name, ilosc: it.ilosc, jednostka: it.jednostka, ...(portion ? { porcja: portion } : {}), gramy: grams, ...pick(wartosci) });
      }
      const sumaPozycji = out.reduce((acc, w) => sumInto(acc, w), zero());
      if (preview) return { podglad: true, zapisano: 0, data: date, posilek: a.posilek, pozycje: out, suma: sumaPozycji, uwaga: 'Nic nie zapisano. Po potwierdzeniu wywołaj dodaj_wpisy bez tylko_podglad.' };
      collections.put(user.id, 'entries', records);
      limits.entriesDone(user.id, records.length);
      return { zapisano: records.length, data: date, posilek: a.posilek, pozycje: out.map((o, i) => ({ id: records[i].id, ...o })), suma: sumaPozycji, dzien: daySummary(user, date, false) };
    },

    async podsumowanie_dnia(user, a) {
      const date = a.data ?? today();
      if (!ISO.test(String(date))) fail('Zła data – użyj RRRR-MM-DD.');
      return daySummary(user, date, true);
    },

    async popraw_wpis(user, a) {
      const cur = currentEntry(user, a.id);
      const e = { ...cur.rec };
      if (a.data !== undefined) { if (!ISO.test(String(a.data))) fail('Zła data.'); e.date = a.data; }
      if (a.posilek !== undefined) { if (!MEALS.includes(a.posilek)) fail('Zły posiłek.'); e.meal = a.posilek; }
      const unit = a.jednostka ?? e.unit;
      if (!UNITS.includes(unit)) fail('Zła jednostka.');
      if (a.ilosc !== undefined || a.jednostka !== undefined || a.gramy !== undefined) {
        const qty = a.ilosc ?? e.qty;
        if (!num(qty) || qty <= 0) fail('ilosc musi być > 0.');
        let grams;
        if (unit === 'g' || unit === 'ml') grams = qty;
        else if (num(a.gramy)) grams = a.gramy;
        else if ((e.unit === 'szt' || e.unit === 'porcja') && num(e.grams) && e.qty > 0) grams = r1((e.grams / e.qty) * qty);
        else fail('Przy zmianie na sztuki/porcje podaj gramy.');
        if (!(grams > 0 && grams <= MAX_GRAMS)) fail(`Masa poza zakresem 0–${MAX_GRAMS} g.`);
        const base = e.na100 && num(e.na100.kcal) ? e.na100 : null;
        e.wartosci = base ? nutrientsFor(base, grams) : scale(e.wartosci, e.grams > 0 ? grams / e.grams : 1);
        e.qty = qty; e.unit = unit; e.grams = grams;
      }
      limits.entries(user.id, 1);
      e._ts = Math.max(now(), cur.ts + 1);
      collections.put(user.id, 'entries', [e]);
      limits.entriesDone(user.id, 1);
      return { poprawiono: entryOut(e), dzien: daySummary(user, e.date, false) };
    },

    async usun_wpis(user, a) {
      const cur = currentEntry(user, a.id);
      limits.entries(user.id, 1);
      collections.put(user.id, 'entries', [{ id: cur.rec.id, _ts: Math.max(now(), cur.ts + 1), deleted: true }]);
      limits.entriesDone(user.id, 1);
      return { usunieto: entryOut(cur.rec), dzien: daySummary(user, cur.rec.date, false) };
    },

    async moje_produkty(user, a) {
      const f = normalizeName(str(a.szukaj, 80)).split(' ').filter(Boolean);
      const rows = q.customs.all(user.id).filter(r => f.every(t => ` ${r.name_norm || ''}`.includes(' ' + t))).slice(0, 20);
      const budget = { left: Infinity };
      return { produkty: rows.map(r => { const p = JSON.parse(r.data); const rec = { ...p, src: 'wlasne' }; return productOut(refFor(user, 'wlasne', p.id, budget), rec); }) };
    },

    async moje_przepisy(user, a) {
      const f = normalizeName(str(a.szukaj, 80)).split(' ').filter(Boolean);
      const budget = { left: Infinity };
      const out = [];
      for (const r of q.recipes.all(user.id)) {
        const p = JSON.parse(r.data);
        const nn = ' ' + normalizeName(p.nazwa);
        if (!f.every(t => nn.includes(' ' + t))) continue;
        const rec = recipeProduct(p);
        const g = rec.porcje[0].g;
        out.push({ ref: refFor(user, 'przepis', p.id, budget), nazwa: rec.nazwa, porcje: rec._porcje, gramyPorcji: g, naPorcje: pick(nutrientsFor(rec.na100, g)) });
        if (out.length >= 20) break;
      }
      return { przepisy: out };
    },

    async dodaj_wlasny_produkt(user, a) {
      const nazwa = str(a.nazwa, 200);
      if (!nazwa) fail('Podaj nazwę.');
      const n = a.na100 || {};
      for (const k of BASIC) if (!num(n[k]) || n[k] < 0) fail(`na100.${k}: liczba ≥ 0.`);
      for (const k of NUTRIENTS) if (n[k] !== undefined && (!num(n[k]) || n[k] < 0)) fail(`na100.${k}: liczba ≥ 0.`);
      if (n.kcal > 900 || n.bialko + n.tluszcz + n.wegle > 100.5) fail('Wartości na 100 g wyglądają na błędne (kcal ≤ 900, białko+tłuszcz+węgle ≤ 100 g) – sprawdź z etykietą.');
      let ean = null;
      if (a.kod_kreskowy != null && a.kod_kreskowy !== '') { ean = normalizeEan(a.kod_kreskowy); if (!ean) fail('Niepoprawny kod kreskowy.'); }
      limits.custom(user.id);
      const na100 = {}; for (const k of NUTRIENTS) if (num(n[k])) na100[k] = r1(n[k]);
      const rec = { id: 'mcp-' + crypto.randomBytes(9).toString('base64url'), _ts: now(), nazwa, marka: str(a.marka, 120) || null, ean, jednostka: a.jednostka === 'ml' ? 'ml' : 'g', na100, porcje: portionsOut(a.porcje, 10) };
      collections.put(user.id, 'custom_products', [rec]);
      const ref = refFor(user, 'wlasne', rec.id, { left: Infinity });
      return { zapisano: true, produkt: productOut(ref, { ...rec, src: 'wlasne' }) };
    },

    async dodaj_przepis(user, a) {
      const rec = {
        id: 'mcp-' + crypto.randomBytes(9).toString('base64url'), _ts: now(), nazwa: recipeName(a.nazwa), porcje: recipePortions(a.porcje),
        wagaGotowego: null, skladniki: await ingredients(user, a.skladniki), ulubiony: false, note: null
      };
      save(user, 'recipes', rec);
      return { zapisano: true, przepis: recipeOut(user, rec) };
    },

    async edytuj_przepis(user, a) {
      const cur = currentRecipe(user, a.ref);
      if (a.nazwa === undefined && a.porcje === undefined && a.skladniki === undefined) fail('Podaj, co zmienić: nazwa, porcje albo skladniki.');
      const rec = { ...cur };
      if (a.nazwa !== undefined) rec.nazwa = recipeName(a.nazwa);
      if (a.porcje !== undefined) rec.porcje = recipePortions(a.porcje);
      if (a.skladniki !== undefined) rec.skladniki = await ingredients(user, a.skladniki, Array.isArray(cur.skladniki) ? cur.skladniki : []);
      rec._ts = Math.max(now(), cur._ts + 1);
      save(user, 'recipes', rec);
      const out = { poprawiono: true, przepis: recipeOut(user, rec) };
      if (a.skladniki !== undefined && num(rec.wagaGotowego) && rec.wagaGotowego > 0) {
        out.uwaga = `Przepis ma wpisaną masę gotowego dania (${r1(rec.wagaGotowego)} g) i ona się nie zmieniła – jeśli jest już nieaktualna, użytkownik poprawi ją w aplikacji.`;
      }
      return out;
    },

    async usun_przepis(user, a) {
      const cur = currentRecipe(user, a.ref);
      save(user, 'recipes', { id: cur.id, _ts: Math.max(now(), cur._ts + 1), deleted: true });
      return { usunieto: str(cur.nazwa, 200) };
    },

    async ustaw_cel(user, a) {
      const row = q.target.get(user.id, 'domyslny');
      const cur = row && !row.deleted ? JSON.parse(row.data) : null;
      const zmiany = {};
      for (const k of BASIC) {
        if (a[k] === undefined) continue;
        const v = num(a[k]) ? r0(a[k]) : NaN;   // pełne kcal i gramy – jak pola na ekranie celów
        const min = k === 'kcal' ? 1 : 0;
        if (!(v >= min && v <= CEL_MAX[k])) fail(`${k}: liczba od ${min} do ${CEL_MAX[k]}.`);
        zmiany[k] = v;
      }
      if (!Object.keys(zmiany).length) fail('Podaj kcal, bialko, tluszcz albo wegle.');
      const base = cur || { kcal: null, bialko: null, tluszcz: null, wegle: null, blonnik: null };
      const cel = { ...base, ...zmiany, id: 'domyslny', rodzaj: 'domyslny', od: base.od ?? null, _ts: Math.max(now(), (row?._ts || 0) + 1) };
      if (!(cel.kcal > 0)) fail('Użytkownik nie ma jeszcze celu – podaj także kcal.');
      // błonnik idzie za kcal (14 g na 1000 kcal), dopóki użytkownik nie wpisał własnej wartości – jak w Goals.jsx
      const blonnik = kcal => r0(kcal * 14 / 1000);
      if (zmiany.kcal && (base.blonnik == null || base.blonnik === blonnik(base.kcal || 0))) cel.blonnik = blonnik(cel.kcal);
      save(user, 'targets', cel);

      const out = { zapisano: true, cel: pick(cel) };
      const uwagi = [];
      const brak = BASIC.filter(k => !num(cel[k]));
      if (brak.length) uwagi.push(`Bez ustalonego celu: ${brak.join(', ')}.`);
      else {
        const zMakro = r0(cel.bialko * 4 + cel.tluszcz * 9 + cel.wegle * 4);
        if (Math.abs(cel.kcal - zMakro) > 5) uwagi.push(`Makro daje ${zMakro} kcal, a cel to ${cel.kcal} kcal (różnica ${Math.abs(cel.kcal - zMakro)} kcal) – zapytaj, czy dopasować.`);
      }
      const trening = collections.list(user.id, 'targets').items.some(x => x.rodzaj === 'trening' && Array.isArray(x.dniTygodnia) && x.dniTygodnia.length);
      if (trening) uwagi.push('Użytkownik ma osobny cel na dni treningowe – pozostał bez zmian (zmiana w aplikacji).');
      if (uwagi.length) out.uwaga = uwagi.join(' ');
      return out;
    },

    async dodaj_wage(user, a) {
      const kg = num(a.kg) ? r1(a.kg) : NaN;
      if (!(kg >= WAGA_KG[0] && kg <= WAGA_KG[1])) fail(`kg: liczba od ${WAGA_KG[0]} do ${WAGA_KG[1]}.`);
      const date = a.data ?? today();
      if (!isoDay(date)) fail('Zła data – użyj RRRR-MM-DD.');
      if (date > today()) fail('Data pomiaru nie może być z przyszłości.');
      const poprzedni = weighings(user, { to: date })[0];
      const rec = { id: 'mcp-' + crypto.randomBytes(9).toString('base64url'), _ts: now(), date, rodzaj: 'waga', wartosc: kg, at: null, zrodlo: 'reczny' };
      save(user, 'readings', rec);
      return { zapisano: true, pomiar: weighingOut(rec), ...(poprzedni ? { poprzedni: weighingOut(poprzedni), zmiana: r1(kg - poprzedni.wartosc) } : {}) };
    },

    async historia_wagi(user, a) {
      const to = a.do ?? today();
      if (!isoDay(to)) fail('do: zła data – użyj RRRR-MM-DD.');
      const from = a.od ?? new Date(Date.parse(to) - (HISTORIA_DNI - 1) * 86400e3).toISOString().slice(0, 10);
      if (!isoDay(from)) fail('od: zła data – użyj RRRR-MM-DD.');
      if (from > to) fail('od nie może być późniejsze niż do.');
      const all = weighings(user, { from, to });
      const out = { od: from, do: to, pomiarow: all.length, pomiary: all.slice(0, POMIARY_MAX).map(weighingOut) };
      if (all.length > 1) out.zmiana = r1(all[0].wartosc - all.at(-1).wartosc);
      if (all.length > POMIARY_MAX) out.uwaga = `Pokazano ${POMIARY_MAX} najnowszych pomiarów (zmiana liczona z całego okresu) – zawęź okres, żeby zobaczyć starsze.`;
      return out;
    }
  };

  /* ---------- pomocnicze ---------- */
  function pick(w) { const o = {}; for (const k of BASIC) o[k] = w?.[k] ?? null; return o; }
  function scale(w, f) { const o = {}; for (const [k, v] of Object.entries(w || {})) o[k] = num(v) ? (k === 'kcal' ? r0(v * f) : r1(v * f)) : v; return o; }
  function currentEntry(user, id) {
    if (!ENTRY_ID.test(String(id || ''))) fail('Zły id wpisu.');
    const row = q.entry.get(user.id, String(id));
    if (!row || row.deleted) fail('Nie ma takiego wpisu w dzienniku tego konta – sprawdź id w podsumowanie_dnia.');
    return { rec: JSON.parse(row.data), ts: row._ts };
  }
  const entryOut = e => ({ id: e.id, data: e.date, posilek: e.meal, nazwa: e.name, ilosc: e.qty, jednostka: e.unit, ...(e.portion ? { porcja: e.portion } : {}), gramy: e.grams, ...pick(e.wartosci) });

  /** Zapis jednego rekordu kolekcji konta w ramach dziennego limitu zmian. */
  function save(user, table, rec) {
    limits.entries(user.id, 1);
    collections.put(user.id, table, [rec]);
    limits.entriesDone(user.id, 1);
  }

  function currentRecipe(user, ref) {
    const row = typeof ref === 'string' && q.refGet.get(user.id, ref);
    if (!row || now() - row.created > REF_TTL_MS) fail(`Nieznany albo nieaktualny ref „${str(ref, 40)}” – pobierz przepisy ponownie (moje_przepisy).`);
    if (row.src !== 'przepis') fail('Ten ref to produkt, a nie przepis – weź ref z moje_przepisy.');
    const r = q.recipe.get(user.id, row.product_id);
    if (!r) fail('Ten przepis już nie istnieje.');
    return JSON.parse(r.data);
  }
  function recipeName(v) {
    const nazwa = str(v, 200);
    if (!nazwa) fail('Podaj nazwę przepisu.');
    if (nazwa.length > MAX_NAZWA_PRZEPISU) fail(`Nazwa przepisu: najwyżej ${MAX_NAZWA_PRZEPISU} znaków.`);
    return nazwa;
  }
  function recipePortions(v) {
    if (!Number.isInteger(v) || v < 1 || v > MAX_PORCJI) fail(`porcje: liczba całkowita od 1 do ${MAX_PORCJI}.`);
    return v;
  }
  /** Składniki z ref (nowe, wartości z bazy) albo nr (obecne, z zapisaną migawką wartości). */
  async function ingredients(user, list, obecne = null) {
    if (!Array.isArray(list) || !list.length) fail('Podaj co najmniej jeden składnik.');
    if (list.length > MAX_SKLADNIKOW) fail(`Najwyżej ${MAX_SKLADNIKOW} składników.`);
    const out = [], uzyte = new Set();
    for (const [i, it] of list.entries()) {
      const at = `Składnik ${i + 1}`;
      if (!it || typeof it !== 'object') fail(`${at}: zły format.`);
      let base = null;
      if (obecne && it.nr !== undefined) {
        if (it.ref !== undefined) fail(`${at}: podaj nr albo ref, nie oba.`);
        base = Number.isInteger(it.nr) ? obecne[it.nr - 1] : null;
        if (!base) fail(`${at}: przepis nie ma składnika nr ${str(String(it.nr), 10)} – sprawdź w szczegoly_produktu.`);
        if (uzyte.has(it.nr)) fail(`${at}: składnik nr ${it.nr} podano dwa razy.`);
        uzyte.add(it.nr);
        if (it.gramy === undefined) { out.push(base); continue; }
      }
      if (!num(it.gramy) || !(it.gramy > 0 && it.gramy <= MAX_GRAMS)) fail(`${at}: gramy – liczba większa od 0, najwyżej ${MAX_GRAMS}.`);
      if (base) { out.push({ ...base, grams: it.gramy }); continue; }
      const { src, rec } = await resolve(user, it.ref);
      const na100 = {};
      for (const k of NUTRIENTS) if (BASIC.includes(k) || rec.na100?.[k] !== undefined) na100[k] = num(rec.na100?.[k]) ? rec.na100[k] : null;
      out.push({ src, productId: String(rec.id), name: str(rec.nazwa, 200) || 'Produkt', grams: it.gramy, na100 });
    }
    return out;
  }
  const ingredientsOut = r => (Array.isArray(r.skladniki) ? r.skladniki : []).map((s, i) => ({ nr: i + 1, nazwa: str(s?.name, 200), gramy: s?.grams ?? null, ...pick(nutrientsFor(s?.na100, num(s?.grams) ? s.grams : 0)) }));
  function recipeOut(user, r) {
    const p = recipeProduct(r), g = p.porcje[0].g, skladniki = ingredientsOut(r);
    return {
      ref: refFor(user, 'przepis', r.id, { left: Infinity }), nazwa: p.nazwa, porcje: p._porcje, gramyPorcji: g,
      naPorcje: pick(nutrientsFor(p.na100, g)), calosc: skladniki.reduce((acc, s) => sumInto(acc, s), zero()), skladniki
    };
  }

  /** Pomiary wagi konta od najnowszego (kolejność w dniu jak weightOrder w aplikacji). */
  const weighings = (user, range) => collections.list(user.id, 'readings', range).items
    .filter(r => r.rodzaj === 'waga' && r.wartosc > 0)
    .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : (b.at || b._ts || 0) - (a.at || a._ts || 0)));
  const weighingOut = r => ({ data: r.date, kg: r1(r.wartosc), zrodlo: r.zrodlo === 'apple_health' ? 'Apple Zdrowie' : 'ręczny' });

  /** Cel dnia: najnowszy (od ≤ data) cel „trening”, gdy dzień tygodnia pasuje, inaczej „domyślny”. */
  function targetFor(user, date) {
    const all = collections.list(user.id, 'targets').items.filter(x => !x.deleted && (!x.od || x.od <= date));
    const dow = new Date(date + 'T12:00:00Z').getUTCDay();
    const newest = arr => arr.sort((a, b) => String(b.od || '').localeCompare(String(a.od || '')) || b._ts - a._ts)[0] || null;
    const tr = newest(all.filter(x => x.rodzaj === 'trening' && Array.isArray(x.dniTygodnia) && x.dniTygodnia.includes(dow)));
    const t = tr || newest(all.filter(x => x.rodzaj !== 'trening'));
    if (!t) return null;
    const o = { rodzaj: t.rodzaj || 'domyslny' };
    for (const k of BASIC) o[k] = num(t[k]) ? t[k] : null;
    return o;
  }
  function daySummary(user, date, withEntries) {
    const items = collections.list(user.id, 'entries', { from: date, to: date }).items;
    const suma = zero();
    const posilki = {};
    for (const e of items) {
      sumInto(suma, e.wartosci);
      if (withEntries) (posilki[e.meal] ||= []).push(entryOut(e));
    }
    const cel = targetFor(user, date);
    const out = { data: date, suma, cel };
    if (cel) { out.pozostalo = {}; for (const k of BASIC) out.pozostalo[k] = num(cel[k]) ? (k === 'kcal' ? cel[k] - suma[k] : r1(cel[k] - suma[k])) : null; }
    if (withEntries) { out.wpisow = items.length; out.posilki = posilki; }
    return out;
  }

  return {
    /** Narzędzia dla zakresów tokenu (bez uprawnienia – nawet ich nie widać). */
    list(scopes) {
      return TOOL_DEFS.filter(t => scopes.includes(t.scope)).map(t => ({
        name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, ...t.annotations },
        // ChatGPT (Apps SDK): schemat uwierzytelnienia per narzędzie.
        _meta: { securitySchemes: [{ type: 'oauth2', scopes: [t.scope] }] }
      }));
    },
    /** → { result } albo { error } (komunikat dla modelu, po polsku). */
    async call(name, args, { user, scopes }) {
      const def = TOOL_DEFS.find(t => t.name === name);
      if (!def || !tools[name]) return { unknown: true };
      if (!scopes.includes(def.scope)) return { error: 'To połączenie ma tylko odczyt – zapis do dziennika wyłączono na ekranie zgody. Użytkownik może podłączyć asystenta ponownie z zapisem.' };
      try {
        limits.call(user.id);
        return { result: await tools[name](user, args && typeof args === 'object' && !Array.isArray(args) ? args : {}) };
      } catch (e) {
        if (e instanceof ToolError || e instanceof LimitError) return { error: e.message };
        if (e?.status === 400 && e?.msg) return { error: e.msg };   // walidacja kolekcji (HttpError)
        throw e;
      }
    }
  };
}
