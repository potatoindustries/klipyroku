// common.js — wspólne funkcje dla plebiscyt.html i admin.html
(function () {
  'use strict';

  const CFG = window.APP_CONFIG || {};
  const JSONBIN_BIN_ID = CFG.JSONBIN_BIN_ID || '';
  const JSONBIN_KEY = CFG.JSONBIN_KEY || '';
  const JSONBIN_KEY_HEADER = CFG.JSONBIN_KEY_HEADER || 'X-Master-Key';
  const ADMIN_IDS = Array.isArray(CFG.ADMIN_IDS) ? CFG.ADMIN_IDS : [];
  const DISCORD_CLIENT_ID = CFG.DISCORD_CLIENT_ID || '';
  const DISCORD_REDIRECT_URI_OVERRIDE = CFG.DISCORD_REDIRECT_URI_OVERRIDE || '';
  const DISCORD_REDIRECT_URI = DISCORD_REDIRECT_URI_OVERRIDE || (location.origin + location.pathname);
  const DISCORD_CONFIGURED = !!DISCORD_CLIENT_ID;
  const JSONBIN_CONFIGURED = !!(JSONBIN_BIN_ID && JSONBIN_KEY);

  const STORAGE_KEY = 'klipyRoku2026';
  const USER_KEY = STORAGE_KEY + ':user';
  const OAUTH_STATE_KEY = STORAGE_KEY + ':oauthState';

  // ===== Stan użytkownika =====
  let currentUser = null;
  try {
    const raw = localStorage.getItem(USER_KEY);
    if (raw) {
      const u = JSON.parse(raw);
      // Walidacja: musi mieć id i name
      if (u && typeof u === 'object' && u.id && u.name) {
        currentUser = u;
      } else {
        // Nieprawidłowy obiekt — usuń z localStorage
        localStorage.removeItem(USER_KEY);
      }
    }
  } catch (e) {
    try { localStorage.removeItem(USER_KEY); } catch (_) {}
  }

  function getCurrentUser() { return currentUser; }
  function setCurrentUser(u) {
    currentUser = u;
    try {
      if (u && u.id && u.name) localStorage.setItem(USER_KEY, JSON.stringify(u));
      else localStorage.removeItem(USER_KEY);
    } catch (e) {}
  }
  function isAdmin() {
    return !!currentUser && ADMIN_IDS.map(String).includes(String(currentUser.id));
  }

  function avatarUrl(u) {
    if (u.avatar) return `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64`;
    let idx = 0;
    try { idx = Number((BigInt(u.id) >> 22n) % 6n); } catch (e) {}
    return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
  }

  // ===== Normalizacja danych z JSONBin =====
  function normalizeBin(d) {
    d = (d && typeof d === 'object') ? d : {};
    if (!d.votes || typeof d.votes !== 'object') d.votes = {};
    d.closed = !!d.closed;
    return d;
  }

  async function throwBinError(res) {
    let body = '';
    try { body = await res.text(); } catch (e) {}
    const err = new Error('JSONBin HTTP ' + res.status + ' ' + body);
    err.status = res.status;
    err.body = body;
    throw err;
  }

  function describeBinError(e) {
    console.error('Błąd JSONBin:', e);
    if (e && (e.status === 401 || e.status === 403)) {
      return 'JSONBin odrzucił klucz (' + e.status + '). Sprawdź konfigurację w pliku config.js.';
    }
    if (e && e.status === 404) return 'Nie znaleziono bina (404). Sprawdź JSONBIN_BIN_ID w config.js.';
    if (e && e.status === 422) return 'JSONBin odrzucił dane (422).';
    if (e && e.status === 429) return 'Limit zapytań JSONBin został wyczerpany (429). Spróbuj za chwilę.';
    if (e && e.status) return 'Błąd JSONBin (' + e.status + ').';
    return 'Brak połączenia z JSONBin (sieć, blokada reklam/rozszerzenie albo CORS). Szczegóły w konsoli (F12).';
  }

  // ===== Centralny menedżer zapytań do JSONBin =====
  const BinManager = {
    cache: { data: null, at: 0 },
    inFlight: null,
    lastRequestAt: 0,
    minIntervalMs: 1000,
    backoffUntil: 0,
    requestCount: 0,
    defaultTTL: 5000,
    syncTTL: 10000,

    canRequest() {
      const now = Date.now();
      if (now < this.backoffUntil) return false;
      if (now - this.lastRequestAt < this.minIntervalMs) return false;
      return true;
    },

    async waitForSlot() {
      const now = Date.now();
      if (now < this.backoffUntil) {
        await new Promise(r => setTimeout(r, this.backoffUntil - now));
      }
      const since = Date.now() - this.lastRequestAt;
      if (since < this.minIntervalMs) {
        await new Promise(r => setTimeout(r, this.minIntervalMs - since));
      }
    },

    async read(ttlMs = this.defaultTTL, forceFresh = false) {
      if (!JSONBIN_CONFIGURED) throw new Error('JSONBin nie skonfigurowany');
      const now = Date.now();
      if (!forceFresh && this.cache.data && (now - this.cache.at) < ttlMs) {
        return this.cache.data;
      }
      if (this.inFlight) return this.inFlight;

      this.inFlight = (async () => {
        try {
          await this.waitForSlot();
          if (!this.canRequest()) {
            if (this.cache.data) return this.cache.data;
            throw new Error('Rate limit — poczekaj chwilę');
          }
          this.requestCount++;
          this.lastRequestAt = Date.now();
          const res = await fetch(`https://api.jsonbin.io/v3/b/${JSONBIN_BIN_ID}/latest`, {
            headers: { [JSONBIN_KEY_HEADER]: JSONBIN_KEY, 'X-Bin-Meta': 'false' }
          });
          if (res.status === 429) {
            this.backoffUntil = Date.now() + 10000;
            await throwBinError(res);
          }
          if (!res.ok) await throwBinError(res);
          let data = await res.json();
          if (data && data.record && !data.votes) data = data.record;
          data = normalizeBin(data);
          this.cache = { data, at: Date.now() };
          return data;
        } finally {
          this.inFlight = null;
        }
      })();
      return this.inFlight;
    },

    async write(data) {
      if (!JSONBIN_CONFIGURED) throw new Error('JSONBin nie skonfigurowany');
      await this.waitForSlot();
      this.requestCount++;
      this.lastRequestAt = Date.now();
      const res = await fetch(`https://api.jsonbin.io/v3/b/${JSONBIN_BIN_ID}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          [JSONBIN_KEY_HEADER]: JSONBIN_KEY
        },
        body: JSON.stringify(data)
      });
      if (!res.ok) await throwBinError(res);
      this.cache = { data, at: Date.now() };
      return data;
    },

    invalidate() {
      this.cache = { data: null, at: 0 };
    }
  };

  // ===== Logowanie przez Discord =====
  function discordLogin() {
    if (!DISCORD_CONFIGURED) {
      alert('Logowanie przez Discord nie jest skonfigurowane.\n\nWpisz Client ID aplikacji Discord w pliku config.js.');
      return;
    }
    if (!/^https?:$/.test(location.protocol)) {
      alert('Discord wymaga, aby strona była otwarta z adresu http(s) (hosting lub localhost), a nie z pliku na dysku.');
      return;
    }
    if (location.origin === 'null' && !DISCORD_REDIRECT_URI_OVERRIDE) {
      alert('Nie da się ustalić adresu strony (otwarta w podglądzie lub z pliku). Otwórz ją z prawdziwego adresu http(s) albo wpisz adres w DISCORD_REDIRECT_URI_OVERRIDE w config.js.');
      return;
    }
    const state = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    try { sessionStorage.setItem(OAUTH_STATE_KEY, state); } catch (e) {}
    const params = new URLSearchParams({
      client_id: DISCORD_CLIENT_ID,
      redirect_uri: DISCORD_REDIRECT_URI,
      response_type: 'token',
      scope: 'identify',
      state
    });
    location.href = 'https://discord.com/oauth2/authorize?' + params.toString();
  }

  async function handleDiscordCallback() {
    if (!location.hash.includes('access_token')) return false;
    const p = new URLSearchParams(location.hash.slice(1));
    const token = p.get('access_token');
    const state = p.get('state');
    history.replaceState(null, '', location.pathname + location.search);

    let expected = null;
    try {
      expected = sessionStorage.getItem(OAUTH_STATE_KEY);
      sessionStorage.removeItem(OAUTH_STATE_KEY);
    } catch (e) {}

    if (!token || !expected || state !== expected) return false;

    try {
      const res = await fetch('https://discord.com/api/users/@me', { headers: { Authorization: 'Bearer ' + token } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const u = await res.json();
      setCurrentUser({ id: u.id, name: u.global_name || u.username, username: u.username, avatar: u.avatar });
      return true;
    } catch (e) {
      return false;
    }
  }

  function discordLogout() {
    setCurrentUser(null);
  }

  // ===== Pomocnicze =====
  function getThumb(clip) {
    if (clip.type === 'image' || /\.(jpg|jpeg|png|webp|gif|avif)(\?.*)?$/i.test(clip.url)) return clip.url;
    const m = clip.url.match(/youtube(?:-nocookie)?\.com\/embed\/([\w-]+)/);
    return m ? `https://img.youtube.com/vi/${m[1]}/mqdefault.jpg` : '';
  }

  function encodeEntry(votes, boostCategory, totalCategories, name) {
    let vs = '';
    for (let i = 0; i < totalCategories; i++) {
      vs += (votes[i] === undefined) ? '-' : Number(votes[i]).toString(36);
    }
    const boost = (boostCategory !== null && votes[boostCategory] !== undefined) ? boostCategory : -1;
    return [String(name).slice(0, 24), vs, boost, Math.floor(Date.now() / 1000)];
  }

  // ===== Eksport =====
  window.KlipyCommon = {
    CFG,
    JSONBIN_BIN_ID,
    JSONBIN_KEY,
    JSONBIN_KEY_HEADER,
    ADMIN_IDS,
    DISCORD_CLIENT_ID,
    DISCORD_CONFIGURED,
    JSONBIN_CONFIGURED,
    STORAGE_KEY,
    USER_KEY,
    OAUTH_STATE_KEY,
    BinManager,
    getCurrentUser,
    setCurrentUser,
    isAdmin,
    avatarUrl,
    discordLogin,
    discordLogout,
    handleDiscordCallback,
    normalizeBin,
    describeBinError,
    getThumb,
    encodeEntry
  };
})();
