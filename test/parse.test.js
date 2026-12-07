'use strict';
const assert = require('assert');
const { parseTelemetry, parseLocation, parseStatus, distanceMeters } = require('../lib/parse');
const { decodeJwtPayload } = require('../lib/ToyotaApi');

assert.deepStrictEqual(parseTelemetry({ fuelType: 'H', odometer: { value: 23456, unit: 'km' }, fuelLevel: 42, distanceToEmpty: { value: 380.4, unit: 'km' }, timestamp: '2026-12-02T17:10:00Z' }),
  { odometer: 23456, fuelLevel: 42, range: 380, timestamp: '2026-12-02T17:10:00Z' });
assert.strictEqual(parseTelemetry({ odometer: { value: 100, unit: 'mi' } }).odometer, 161);

const loc = parseLocation({ vehicleLocation: { latitude: 52.09, longitude: 5.12, displayName: 'Utrecht' } });
assert.strictEqual(loc.address, 'Utrecht');
assert.deepStrictEqual(parseLocation({}), {});

const lockedAll = { doors: { driver: { lockStatus: { status: 'locked' }, openStatus: { status: 'close' } }, passenger: { lockStatus: { status: 'LOCKED' } }, hood: { openStatus: { status: 'close' } } }, windows: { driver: { status: 'close' } }, overallWarningCounts: 0 };
let s = parseStatus(lockedAll);
assert.strictEqual(s.locked, true); assert.strictEqual(s.doorOpen, false); assert.strictEqual(s.windowOpen, false); assert.strictEqual(s.warnings, 0);
s = parseStatus({ doors: { driver: { lockStatus: { status: 'unlocked' }, openStatus: { status: 'open' } } }, windows: { rearLeft: { status: 'open' } } });
assert.strictEqual(s.locked, false); assert.strictEqual(s.doorOpen, true); assert.strictEqual(s.windowOpen, true);
s = parseStatus({});
assert.strictEqual(s.locked, null); assert.strictEqual(s.doorOpen, null);

assert.ok(Math.abs(distanceMeters(52.0, 5.0, 52.001, 5.0) - 111) < 2);

const jwt = ['x', Buffer.from(JSON.stringify({ uuid: 'abc-123' })).toString('base64url'), 'y'].join('.');
assert.strictEqual(decodeJwtPayload(jwt).uuid, 'abc-123');
console.log('Alle tests geslaagd');

// ---- electric ----
const { parseElectric, chargingState, vehicleInfo } = require('../lib/parse');
assert.strictEqual(chargingState('charging'), 'plugged_in_charging');
assert.strictEqual(chargingState('chargeComplete'), 'plugged_in');
assert.strictEqual(chargingState('none'), 'plugged_out');
assert.strictEqual(chargingState('somethingNew'), null);
let e = parseElectric({ batteryLevel: 63, chargingStatus: 'charging', remainingChargeTime: 95, evRange: { value: 250.6, unit: 'km' } });
assert.deepStrictEqual([e.batteryLevel, e.chargingState, e.remainingChargeTime, e.evRange], [63, 'plugged_in_charging', 95, 251]);
e = parseElectric({ batteryLevel: 80, chargingStatus: 'none', remainingChargeTime: 65535 });
assert.strictEqual(e.remainingChargeTime, 0);
e = parseElectric({ batteryLevel: 80, chargingStatus: 'weird', remainingChargeTime: 65535 });
assert.strictEqual(e.remainingChargeTime, null);
e = parseElectric({ chargingStatus: 'chargeComplete', remainingChargeTime: 10 });
assert.strictEqual(e.remainingChargeTime, 0);

assert.strictEqual(vehicleInfo({ fuelType: 'B' }).powertrain, 'hybrid');
assert.strictEqual(vehicleInfo({ fuelType: 'B' }).electric, false);
assert.strictEqual(vehicleInfo({ fuelType: 'E' }).electric, true);
assert.strictEqual(vehicleInfo({ fuelType: 'I' }).powertrain, 'phev');
assert.strictEqual(vehicleInfo({ fuelType: 'B', extendedCapabilities: { telemetryCapable: false } }).telemetry, false);
assert.strictEqual(vehicleInfo({ fuelType: 'B' }).location, null);
console.log('EV-tests geslaagd');
