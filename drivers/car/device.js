'use strict';

const Homey = require('homey');
const { ToyotaApi } = require('../../lib/ToyotaApi');
const {
  parseTelemetry, parseLocation, parseStatus, parseElectric, vehicleInfo, distanceMeters,
} = require('../../lib/parse');

const AUTH_CODES = ['invalid_credentials', 'invalid_user', 'mfa'];
const MAX_FAILURES_BEFORE_UNAVAILABLE = 3;
const EV_CAPABILITIES = ['measure_battery', 'ev_charging_state', 'toyota_ev_range', 'toyota_charge_time'];

class ToyotaDevice extends Homey.Device {

  async onInit() {
    this.vin = this.getData().id;
    this.failures = 0;
    this.polling = false;
    this._createApi();
    this._schedulePolling();
    // Wait a moment so Homey has finished booting, then set up and fetch.
    this.homey.setTimeout(async () => {
      await this._ensureVehicleInfo();
      await this.poll();
    }, 5000);
  }

  _createApi() {
    this.api = new ToyotaApi({
      username: this.getStoreValue('username'),
      password: this.getStoreValue('password'),
      tokens: this.getStoreValue('tokens'),
      onTokens: (tokens) => this.setStoreValue('tokens', tokens),
      log: this.log.bind(this),
    });
  }

  async updateCredentials({
    username, password, tokens, vehicle,
  }) {
    await this.setStoreValue('username', username);
    await this.setStoreValue('password', password);
    await this.setStoreValue('tokens', tokens);
    if (vehicle) await this.setStoreValue('vehicle', vehicle);
    this._createApi();
    await this._syncCapabilities();
    await this.setAvailable();
    await this.poll();
  }

  /** Devices added with version 1.0.0 don't know their powertrain yet: look it up once. */
  async _ensureVehicleInfo() {
    if (!this.getStoreValue('vehicle')) {
      try {
        const vehicles = await this.api.getVehicles();
        const vehicle = vehicles.find((v) => v.vin === this.vin);
        if (vehicle) await this.setStoreValue('vehicle', vehicleInfo(vehicle));
      } catch (err) {
        this.error('Autogegevens ophalen mislukt:', err.message);
      }
    }
    await this._syncCapabilities();
  }

  /** Show battery and charging only for electric cars and plug-in hybrids; hide fuel for full EVs. */
  async _syncCapabilities() {
    const vehicle = this.getStoreValue('vehicle');
    if (!vehicle) return;

    const wanted = new Set();
    const unwanted = new Set();
    for (const cap of EV_CAPABILITIES) (vehicle.electric ? wanted : unwanted).add(cap);
    (vehicle.powertrain === 'ev' ? unwanted : wanted).add('toyota_fuel_level');

    for (const cap of wanted) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch((err) => this.error(cap, err.message));
    }
    for (const cap of unwanted) {
      if (this.hasCapability(cap)) await this.removeCapability(cap).catch((err) => this.error(cap, err.message));
    }

    // Homey advises setting the energy config once, so only when it isn't set yet.
    const energy = typeof this.getEnergy === 'function' ? this.getEnergy() : null;
    if (vehicle.electric && typeof this.setEnergy === 'function' && !(energy && energy.electricCar === true)) {
      await this.setEnergy({ ...(energy || {}), electricCar: true }).catch((err) => this.error('setEnergy', err.message));
    }
  }

  _schedulePolling() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    const minutes = Math.max(5, Number(this.getSetting('poll_interval')) || 15);
    this.pollTimer = this.homey.setInterval(() => this.poll(), minutes * 60 * 1000);
  }

  async onSettings({ changedKeys }) {
    if (changedKeys.includes('poll_interval')) this._schedulePolling();
    if (changedKeys.includes('home_radius')) this.homey.setTimeout(() => this.poll(), 1000);
  }

  onUninit() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
  }

  onDeleted() {
    this.onUninit();
  }

  async poll({ throwErrors = false } = {}) {
    if (this.polling) return;
    this.polling = true;
    try {
      const vehicle = this.getStoreValue('vehicle') || {};
      // false = car says it doesn't support this; null/undefined = unknown, so we try.
      const jobs = [
        { name: 'telemetry', enabled: vehicle.telemetry !== false, fetch: () => this.api.getTelemetry(this.vin), apply: (d) => this._applyTelemetry(parseTelemetry(d)) },
        { name: 'electric', enabled: vehicle.electric === true, fetch: () => this.api.getElectric(this.vin), apply: (d) => this._applyElectric(parseElectric(d)) },
        { name: 'location', enabled: vehicle.location !== false, fetch: () => this.api.getLocation(this.vin), apply: (d) => this._applyLocation(parseLocation(d)) },
        { name: 'status', enabled: vehicle.status !== false, fetch: () => this.api.getStatus(this.vin), apply: (d) => this._applyStatus(parseStatus(d)) },
      ].filter((job) => job.enabled);

      // One after the other: Toyota rate-limits bursts of simultaneous requests.
      const timestamps = [];
      const errors = [];
      for (const job of jobs) {
        try {
          const data = await job.fetch();
          timestamps.push(await job.apply(data));
        } catch (err) {
          if (AUTH_CODES.includes(err.code)) throw err;
          errors.push(err);
          this.log(`${job.name} niet opgehaald:`, err.message);
        }
      }
      if (jobs.length > 0 && errors.length === jobs.length) throw errors[0];

      await this._applyLastUpdate(timestamps);

      this.failures = 0;
      if (!this.getAvailable()) await this.setAvailable();
    } catch (err) {
      this.failures += 1;
      this.error('Ophalen mislukt:', err.message);
      if (AUTH_CODES.includes(err.code)) {
        await this.setUnavailable(this.homey.__('device.login_failed'));
      } else if (this.failures >= MAX_FAILURES_BEFORE_UNAVAILABLE) {
        await this.setUnavailable(err.message);
      }
      if (throwErrors) throw err;
    } finally {
      this.polling = false;
    }
  }

  /** Sets a capability and returns the previous value, or undefined when nothing changed. */
  async _set(capability, value) {
    if (value === null || value === undefined || !this.hasCapability(capability)) return undefined;
    const previous = this.getCapabilityValue(capability);
    if (previous === value) return undefined;
    await this.setCapabilityValue(capability, value).catch((err) => this.error(capability, err.message));
    return previous;
  }

  async _applyTelemetry({
    odometer, fuelLevel, range, timestamp,
  }) {
    const { driver } = this;

    const prevFuel = await this._set('toyota_fuel_level', fuelLevel);
    if (prevFuel !== undefined) driver.trigger('fuel_level_changed', this, { fuel_level: fuelLevel });

    const prevRange = await this._set('toyota_range', range);
    if (prevRange !== undefined) driver.trigger('range_changed', this, { range });

    const prevOdo = await this._set('toyota_odometer', odometer);
    if (prevOdo !== undefined) {
      const distance = typeof prevOdo === 'number' ? Math.max(0, odometer - prevOdo) : 0;
      driver.trigger('odometer_changed', this, { odometer, distance });
    }
    return timestamp;
  }

  async _applyElectric({
    batteryLevel, evRange, chargingState, chargingStatusRaw, remainingChargeTime, timestamp,
  }) {
    const { driver } = this;
    if (chargingStatusRaw && chargingState === null) {
      this.log('Onbekende laadstatus van Toyota:', chargingStatusRaw);
    }

    const prevBattery = await this._set('measure_battery', batteryLevel);
    if (prevBattery !== undefined) driver.trigger('battery_level_changed', this, { battery: batteryLevel });

    await this._set('toyota_ev_range', evRange);
    await this._set('toyota_charge_time', remainingChargeTime);

    const prevState = await this._set('ev_charging_state', chargingState);
    if (typeof prevState === 'string') {
      const battery = typeof batteryLevel === 'number' ? batteryLevel : (this.getCapabilityValue('measure_battery') || 0);
      const wasCharging = prevState === 'plugged_in_charging';
      const isCharging = chargingState === 'plugged_in_charging';
      if (!wasCharging && isCharging) driver.trigger('charging_started', this, { battery });
      if (wasCharging && !isCharging) driver.trigger('charging_stopped', this, { battery });

      const wasPlugged = prevState.startsWith('plugged_in');
      const isPlugged = chargingState.startsWith('plugged_in');
      if (!wasPlugged && isPlugged) driver.trigger('plugged_in', this);
      if (wasPlugged && !isPlugged) driver.trigger('unplugged', this);
    }
    return timestamp;
  }

  async _applyLocation({
    latitude, longitude, address, timestamp,
  }) {
    if (typeof latitude !== 'number') return null;

    await this._set('toyota_location', address || `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);

    const homeLat = this.homey.geolocation.getLatitude();
    const homeLon = this.homey.geolocation.getLongitude();
    if (typeof homeLat === 'number' && typeof homeLon === 'number') {
      const radius = Number(this.getSetting('home_radius')) || 250;
      const atHome = distanceMeters(latitude, longitude, homeLat, homeLon) <= radius;
      const previous = await this._set('toyota_at_home', atHome);
      // Only trigger on a real change, not on the very first reading.
      if (typeof previous === 'boolean') {
        this.driver.trigger(atHome ? 'arrived_home' : 'left_home', this);
      }
    }
    return timestamp;
  }

  async _applyStatus({
    locked, doorOpen, windowOpen, warnings, timestamp,
  }) {
    const prevLocked = await this._set('toyota_locked', locked);
    if (typeof prevLocked === 'boolean') {
      this.driver.trigger(locked ? 'car_locked' : 'car_unlocked', this);
    }

    await this._set('alarm_contact', doorOpen);
    await this._set('toyota_window_open', windowOpen);

    const prevWarnings = await this._set('toyota_warnings', warnings);
    if (prevWarnings !== undefined && warnings > (prevWarnings || 0)) {
      this.driver.trigger('warning_appeared', this, { warnings });
    }
    return timestamp;
  }

  async _applyLastUpdate(timestamps) {
    const times = timestamps
      .filter(Boolean)
      .map((t) => new Date(t))
      .filter((d) => !Number.isNaN(d.getTime()));
    if (times.length === 0) return;

    const newest = new Date(Math.max(...times.map((d) => d.getTime())));
    const locale = this.homey.i18n.getLanguage() === 'nl' ? 'nl-NL' : 'en-GB';
    const text = newest.toLocaleString(locale, {
      timeZone: this.homey.clock.getTimezone(),
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
    await this._set('toyota_last_update', text);
  }

}

module.exports = ToyotaDevice;
