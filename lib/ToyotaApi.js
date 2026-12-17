'use strict';

const crypto = require('crypto');

/*
 * Client for Toyota Connected Services Europe (the backend of the MyToyota app).
 * This is an unofficial API. Endpoints and constants follow the community
 * library pytoyoda (https://github.com/pytoyoda/pytoyoda) and its fix for issue #378,
 * MIT license, Copyright (c) 2021 Simon Hansen. See THIRD_PARTY_NOTICES.
 */

// Since 2026-12-16 Toyota's gateway rejects requests without x-osname and
// rejects older app versions ("2.14.0 is not allowed"). CLIENT_VERSION is also
// the HMAC key for x-client-ref. See https://github.com/pytoyoda/pytoyoda/issues/378.
const CLIENT_VERSION = '2.26.1';
const CLIENT_OS_NAME = 'Android';
const API_BASE_URL = 'https://ctpa-oneapi.tceu-ctp-prd.toyotaconnectedeurope.io';
const API_KEY = 'tTZipv6liF74PwMfk9Ed68AQ0bISswwf3iHQdqcF';

const AUTH_HOST = 'https://b2c-login.toyota-europe.com';
const AUTHENTICATE_URL = `${AUTH_HOST}/json/realms/root/realms/tme/authenticate?authIndexType=service&authIndexValue=oneapp`;
const AUTHORIZE_URL = `${AUTH_HOST}/oauth2/realms/root/realms/tme/authorize?client_id=oneapp&scope=openid+profile+write&response_type=code&redirect_uri=com.toyota.oneapp:/oauth2Callback&code_challenge=plain&code_challenge_method=plain`;
const ACCESS_TOKEN_URL = `${AUTH_HOST}/oauth2/realms/root/realms/tme/access_token`;

const CLIENT_ID = 'oneapp';
const REDIRECT_URI = 'com.toyota.oneapp:/oauth2Callback';
const BASIC_AUTH = 'basic b25lYXBwOm9uZWFwcA==';

const ENDPOINTS = {
  vehicles: '/v2/vehicle/guid',
  telemetry: '/v3/telemetry',
  location: '/v1/location',
  status: '/v1/vehicle/status',
  electric: '/v1/vehicle/electric/status',
};

const TIMEOUT_MS = 30000;

class ToyotaError extends Error {
  constructor(message, { code, status } = {}) {
    super(message);
    this.name = 'ToyotaError';
    this.code = code;
    this.status = status;
  }
}

function decodeJwtPayload(jwt) {
  const part = String(jwt).split('.')[1];
  if (!part) throw new ToyotaError('Ongeldig id_token ontvangen', { code: 'login' });
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

class ToyotaApi {
  /**
   * @param {object} opts
   * @param {string} opts.username
   * @param {string} opts.password
   * @param {object} [opts.tokens] previously saved tokens
   * @param {function} [opts.onTokens] called with new tokens so they can be stored
   * @param {function} [opts.log]
   */
  constructor({ username, password, tokens = null, onTokens = null, log = () => {} }) {
    this.username = username;
    this.password = password;
    this.tokens = tokens;
    this.onTokens = onTokens;
    this.log = log;
    this._loginPromise = null;
  }

  // ---------- authentication ----------

  _tokenValid() {
    return Boolean(this.tokens && this.tokens.accessToken && this.tokens.expiresAt > Date.now() + 60000);
  }

  async login() {
    if (this._tokenValid()) return;
    // Avoid parallel logins when several requests start at once.
    if (!this._loginPromise) {
      this._loginPromise = this._doLogin().finally(() => { this._loginPromise = null; });
    }
    await this._loginPromise;
  }

  async _doLogin() {
    if (this.tokens && this.tokens.refreshToken) {
      try {
        await this._refresh();
        return;
      } catch (err) {
        this.log('Token vernieuwen mislukt, opnieuw inloggen:', err.message);
      }
    }
    await this._authenticate();
  }

  async _authenticate() {
    let data = {};
    let tokenId = null;

    for (let i = 0; i < 10 && !tokenId; i++) {
      if (Array.isArray(data.callbacks)) {
        for (const cb of data.callbacks) {
          const label = cb.output && cb.output[0] && cb.output[0].value;
          if (cb.type === 'NameCallback' && label === 'User Name') {
            cb.input[0].value = this.username;
          } else if (cb.type === 'PasswordCallback') {
            cb.input[0].value = this.password;
          } else if (cb.type === 'TextOutputCallback' && label === 'User Not Found') {
            throw new ToyotaError('Gebruiker niet gevonden. Controleer je e-mailadres.', { code: 'invalid_user' });
          } else if (cb.type === 'NameCallback' && /otp|code/i.test(String(label))) {
            throw new ToyotaError('Je MyToyota-account vraagt om een verificatiecode (2FA). Dat wordt nog niet ondersteund.', { code: 'mfa' });
          }
        }
      }

      const res = await this._fetch(AUTHENTICATE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data),
      });
      const text = await res.text();
      if (res.status === 401) {
        throw new ToyotaError('Inloggen mislukt. Controleer je e-mailadres en wachtwoord.', { code: 'invalid_credentials', status: 401 });
      }
      if (res.status !== 200) {
        throw new ToyotaError(`Inloggen mislukt (${res.status})`, { code: 'login', status: res.status });
      }
      data = JSON.parse(text);
      if (data.tokenId) tokenId = data.tokenId;
    }

    if (!tokenId) throw new ToyotaError('Inloggen mislukt: geen token ontvangen', { code: 'login' });

    // Authorize: expect a 302 redirect with ?code= in the Location header.
    const authRes = await this._fetch(AUTHORIZE_URL, {
      method: 'GET',
      headers: { cookie: `iPlanetDirectoryPro=${tokenId}` },
      redirect: 'manual',
    });
    const location = authRes.headers.get('location');
    if (authRes.status !== 302 || !location) {
      throw new ToyotaError(`Autorisatie mislukt (${authRes.status})`, { code: 'login', status: authRes.status });
    }
    const code = new URL(location.replace(/^com\.toyota\.oneapp:/, 'https://callback')).searchParams.get('code');
    if (!code) throw new ToyotaError('Autorisatie mislukt: geen code ontvangen', { code: 'login' });

    await this._tokenRequest({
      client_id: CLIENT_ID,
      code,
      redirect_uri: REDIRECT_URI,
      grant_type: 'authorization_code',
      code_verifier: 'plain',
    });
  }

  async _refresh() {
    await this._tokenRequest({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      grant_type: 'refresh_token',
      code_verifier: 'plain',
      refresh_token: this.tokens.refreshToken,
    });
  }

  async _tokenRequest(form) {
    const res = await this._fetch(ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: {
        authorization: BASIC_AUTH,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(form).toString(),
    });
    if (res.status !== 200) {
      throw new ToyotaError(`Token ophalen mislukt (${res.status})`, { code: 'login', status: res.status });
    }
    const json = await res.json();
    for (const field of ['access_token', 'id_token', 'refresh_token', 'expires_in']) {
      if (!(field in json)) throw new ToyotaError(`Token ophalen mislukt: ${field} ontbreekt`, { code: 'login' });
    }
    const { uuid } = decodeJwtPayload(json.id_token);
    if (!uuid) throw new ToyotaError('Token ophalen mislukt: uuid ontbreekt', { code: 'login' });

    this.tokens = {
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      uuid,
      expiresAt: Date.now() + Number(json.expires_in) * 1000,
    };
    if (this.onTokens) {
      try { await this.onTokens(this.tokens); } catch (err) { this.log('Tokens opslaan mislukt:', err.message); }
    }
  }

  // ---------- requests ----------

  _headers(vin) {
    const { uuid, accessToken } = this.tokens;
    const headers = {
      'x-api-key': API_KEY,
      API_KEY,
      'x-guid': uuid,
      guid: uuid,
      'x-client-ref': crypto.createHmac('sha256', CLIENT_VERSION).update(uuid).digest('hex'),
      'x-correlationid': crypto.randomUUID(),
      'x-appversion': CLIENT_VERSION,
      'x-osname': CLIENT_OS_NAME,
      'x-channel': 'ONEAPP',
      'x-brand': 'T',
      'x-region': 'EU',
      'x-user-region': 'EU',
      authorization: `Bearer ${accessToken}`,
      'user-agent': 'okhttp/4.10.0',
      accept: 'application/json',
    };
    if (vin) headers.vin = vin;
    return headers;
  }

  async request(endpoint, vin, { retryAuth = true } = {}) {
    await this.login();
    const backoffs = [2000, 4000, 8000];

    for (let attempt = 0; ; attempt++) {
      const res = await this._fetch(`${API_BASE_URL}${endpoint}`, {
        method: 'GET',
        headers: this._headers(vin),
      });

      if (res.status === 200 || res.status === 202) {
        const text = await res.text();
        return text ? JSON.parse(text) : {};
      }

      if (res.status === 401 && retryAuth) {
        // Token rejected: force a fresh login once.
        this.tokens = { ...this.tokens, expiresAt: 0 };
        return this.request(endpoint, vin, { retryAuth: false });
      }

      const transient = res.status === 429 || res.status >= 500;
      if (!transient || attempt >= backoffs.length) {
        const body = await res.text().catch(() => '');
        throw new ToyotaError(`Toyota API ${res.status} op ${endpoint}: ${body.slice(0, 200)}`, { code: 'api', status: res.status });
      }
      await new Promise((r) => setTimeout(r, backoffs[attempt]));
    }
  }

  async _fetch(url, options) {
    try {
      return await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw new ToyotaError(`Geen verbinding met Toyota: ${err.message}`, { code: 'network' });
    }
  }

  // ---------- data ----------

  async getVehicles() {
    const json = await this.request(ENDPOINTS.vehicles);
    return Array.isArray(json.payload) ? json.payload : [];
  }

  async getTelemetry(vin) {
    return (await this.request(ENDPOINTS.telemetry, vin)).payload || null;
  }

  async getLocation(vin) {
    return (await this.request(ENDPOINTS.location, vin)).payload || null;
  }

  async getStatus(vin) {
    return (await this.request(ENDPOINTS.status, vin)).payload || null;
  }

  async getElectric(vin) {
    return (await this.request(ENDPOINTS.electric, vin)).payload || null;
  }

}

module.exports = { ToyotaApi, ToyotaError, decodeJwtPayload };
