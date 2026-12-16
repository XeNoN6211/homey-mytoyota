'use strict';
// Runs the device logic against a small fake Homey, with a fake electric car.
const assert = require('assert');
const Module = require('module');

class FakeDevice {
  constructor() {
    this.caps = new Map(); this.store = {}; this.settings = { poll_interval: 15, home_radius: 250 }; this.available = true; this.energy = null; this.errors = [];
    this.homey = {
      setTimeout: () => 0, setInterval: () => 0, clearInterval() {}, __: (k) => k,
      geolocation: { getLatitude: () => 52.0, getLongitude: () => 5.0 },
      clock: { getTimezone: () => 'Europe/Amsterdam' }, i18n: { getLanguage: () => 'nl' },
    };
  }
  getData() { return { id: 'VIN1' }; }
  getStoreValue(k) { return this.store[k]; }
  async setStoreValue(k, v) { this.store[k] = v; }
  getSetting(k) { return this.settings[k]; }
  hasCapability(c) { return this.caps.has(c); }
  async addCapability(c) { this.caps.set(c, null); }
  async removeCapability(c) { this.caps.delete(c); }
  getCapabilityValue(c) { return this.caps.get(c); }
  async setCapabilityValue(c, v) { this.caps.set(c, v); }
  getAvailable() { return this.available; }
  async setAvailable() { this.available = true; }
  async setUnavailable() { this.available = false; }
  getEnergy() { return this.energy; }
  async setEnergy(e) { this.energy = e; }
  log() {}
  error(...a) { this.errors.push(a.join(' ')); }
}
const origLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { Device: FakeDevice, Driver: class {}, App: class {} };
  return origLoad.call(this, request, ...rest);
};
const ToyotaDevice = require('../drivers/car/device');

(async () => {
  const d = new ToyotaDevice();
  ['toyota_fuel_level', 'toyota_range', 'toyota_odometer', 'toyota_locked', 'alarm_contact', 'toyota_window_open',
    'toyota_at_home', 'toyota_location', 'toyota_warnings', 'toyota_last_update'].forEach((c) => d.caps.set(c, null));
  const fired = [];
  d.driver = { trigger: (id) => { fired.push(id); return Promise.resolve(); } };
  d.vin = 'VIN1'; d.failures = 0;
  let charging = 'none'; let battery = 40; let lat = 52.0;
  d.api = {
    getVehicles: async () => [{ vin: 'VIN1', fuelType: 'E' }],
    getTelemetry: async () => ({ odometer: { value: 1200, unit: 'km' }, distanceToEmpty: { value: 300, unit: 'km' }, timestamp: '2026-12-07T08:00:00Z' }),
    getElectric: async () => ({ batteryLevel: battery, chargingStatus: charging, remainingChargeTime: charging === 'charging' ? 90 : 65535 }),
    getLocation: async () => ({ vehicleLocation: { latitude: lat, longitude: 5.0 } }),
    getStatus: async () => ({ doors: { driver: { lockStatus: { status: 'locked' } } }, overallWarningCounts: 0 }),
  };

  await d._ensureVehicleInfo();
  assert.ok(d.hasCapability('measure_battery') && d.hasCapability('ev_charging_state'));
  assert.ok(!d.hasCapability('toyota_fuel_level'), 'full EV has no fuel level');
  assert.deepStrictEqual(d.energy, { electricCar: true });

  await d.poll(); fired.length = 0;
  charging = 'charging'; lat = 52.05; await d.poll();
  battery = 100; charging = 'chargeComplete'; lat = 52.0; await d.poll();
  assert.deepStrictEqual(fired, ['charging_started', 'plugged_in', 'left_home', 'battery_level_changed', 'charging_stopped', 'arrived_home']);
  assert.strictEqual(d.getCapabilityValue('toyota_charge_time'), 0);
  assert.strictEqual(d.getCapabilityValue('toyota_locked'), true);
  assert.deepStrictEqual(d.errors, []);

  // Hybrid (Yaris Cross): no battery parts, fuel stays.
  const h = new ToyotaDevice(); h.caps.set('toyota_fuel_level', null); h.store.vehicle = { powertrain: 'hybrid', electric: false };
  await h._syncCapabilities();
  assert.deepStrictEqual([...h.caps.keys()], ['toyota_fuel_level']);
  assert.strictEqual(h.energy, null);
  console.log('Apparaat-tests geslaagd');
})().catch((e) => { console.error(e); process.exit(1); });
