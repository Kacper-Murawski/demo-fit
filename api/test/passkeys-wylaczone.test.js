// Demo Fit: FIT_PASSKEYS=0 (config.passkeys === false) wyłącza klucze dostępu – serwer to zgłasza i odrzuca trasy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './helpers.js';

const POST = (t, p, extra = {}) => t.api(p, { method: 'POST', body: '{}', ...extra });

test('passkeys domyślnie włączone: konfiguracja to zgłasza', async () => {
  const t = await startApp();
  try {
    const cfg = await (await t.api('/api/auth/config')).json();
    assert.equal(cfg.passkey, true);
    const { cookie } = await t.login();
    const me = await (await t.api('/api/me', { headers: { Cookie: cookie } })).json();
    assert.equal(me.funkcje.passkeys, true);
  } finally { await t.stop(); }
});

test('passkeys wyłączone: konfiguracja, /api/me i każda trasa kluczy → 403', async () => {
  const t = await startApp({ passkeys: false });
  try {
    const cfg = await (await t.api('/api/auth/config')).json();
    assert.equal(cfg.passkey, false);
    for (const p of ['/api/register/passkey/options', '/api/register/passkey/verify', '/api/login/passkey/options', '/api/login/passkey/verify']) {
      const r = await POST(t, p);
      assert.equal(r.status, 403, p);
      assert.equal((await r.json()).error, 'passkey-wylaczone', p);
    }
    const { cookie } = await t.login();
    const me = await (await t.api('/api/me', { headers: { Cookie: cookie } })).json();
    assert.equal(me.funkcje.passkeys, false);
    for (const p of ['/api/passkeys/options', '/api/passkeys/verify']) {
      const r = await POST(t, p, { headers: { Cookie: cookie } });
      assert.equal(r.status, 403, p);
    }
    // lista kluczy dalej działa (żeby dało się usunąć stare)
    assert.equal((await t.api('/api/passkeys', { headers: { Cookie: cookie } })).status, 200);
  } finally { await t.stop(); }
});

test('dokumenty: linki do regulaminu i polityki trafiają do konfiguracji', async () => {
  const t = await startApp({ legal: { version: '2026-12-04', terms: 'https://x.test/regulamin', privacy: 'https://x.test/prywatnosc' } });
  try {
    const cfg = await (await t.api('/api/auth/config')).json();
    assert.deepEqual(cfg.dokumenty, { wersja: '2026-12-04', regulamin: 'https://x.test/regulamin', prywatnosc: 'https://x.test/prywatnosc' });
  } finally { await t.stop(); }
});
