'use strict';
const assert = require('assert');
const { ToyotaApi } = require('../lib/ToyotaApi');
const idToken = ['x', Buffer.from(JSON.stringify({ uuid: 'u-1' })).toString('base64url'), 'y'].join('.');
const calls = [];
let step = 0;
global.fetch = async (url, opts) => {
  calls.push({ url, opts });
  const res = (status, body, headers = {}) => ({ status, headers: new Map(Object.entries(headers)), text: async () => JSON.stringify(body), json: async () => body });
  if (url.includes('/authenticate')) {
    step++;
    if (step === 1) return res(200, { callbacks: [{ type: 'NameCallback', output: [{ value: 'User Name' }], input: [{ value: '' }] }] });
    const sent = JSON.parse(opts.body);
    if (step === 2) { assert.strictEqual(sent.callbacks[0].input[0].value, 'me@x.nl'); return res(200, { callbacks: [{ type: 'PasswordCallback', output: [{ value: 'Password' }], input: [{ value: '' }] }] }); }
    assert.strictEqual(sent.callbacks[0].input[0].value, 'geheim');
    return res(200, { tokenId: 'T1' });
  }
  if (url.includes('/authorize')) { assert.strictEqual(opts.headers.cookie, 'iPlanetDirectoryPro=T1'); assert.strictEqual(opts.redirect, 'manual'); return res(302, '', { location: 'com.toyota.oneapp:/oauth2Callback?code=C9&iss=x' }); }
  if (url.includes('/access_token')) { assert.ok(opts.body.includes('code=C9')); return res(200, { access_token: 'A', id_token: idToken, refresh_token: 'R', expires_in: 3600 }); }
  if (url.endsWith('/v2/vehicle/guid')) { assert.strictEqual(opts.headers.authorization, 'Bearer A'); assert.strictEqual(opts.headers['x-guid'], 'u-1'); assert.strictEqual(opts.headers['x-osname'], 'Android'); assert.strictEqual(opts.headers['x-appversion'], '2.26.1'); assert.strictEqual(opts.headers['x-client-ref'], require('crypto').createHmac('sha256', '2.26.1').update('u-1').digest('hex')); return res(200, { payload: [{ vin: 'VIN1', nickName: 'Yaris Cross' }] }); }
  throw new Error('unexpected ' + url);
};
(async () => {
  let saved = null;
  const api = new ToyotaApi({ username: 'me@x.nl', password: 'geheim', onTokens: (t) => { saved = t; } });
  const v = await api.getVehicles();
  assert.strictEqual(v[0].vin, 'VIN1');
  assert.strictEqual(saved.uuid, 'u-1');
  // headers.get used on a Map works the same as Headers.get
  console.log('API-flow test geslaagd,', calls.length, 'requests');
})().catch((e) => { console.error(e); process.exit(1); });
