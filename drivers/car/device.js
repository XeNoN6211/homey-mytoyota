'use strict';

const Homey = require('homey');
const { ToyotaApi } = require('../../lib/ToyotaApi');
const {
  parseTelemetry, parseLocation, parseStatus, distanceMeters,
} = require('../../lib/parse');

const AUTH_CODES = ['invalid_credentials', 'invalid_user', 'mfa'];
const MAX_FAILURES_BEFORE_UNAVAILABLE = 3;

class ToyotaDevice extends Homey.Device {

  async onInit() {
    this.vin = this.getData().id;
    this.failures = 0;
    this.polling = false;
    this._createApi();
    this._schedulePolling();
    // First poll shortly after start, so Homey has finished booting.
    this.homey.setTimeout(() => this.poll(), 5000);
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

  async updateCredentials({ username, password, tokens }) {
    await this.setStoreValue('username', username);
    await this.setStoreValue('password', password);
    await this.setStoreValue('tokens', tokens);
    this._createApi();
    await this.setAvailable();
    await this.poll();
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

  onDeleted() {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
  }

  async poll({ throwErrors = false } = {}) {
    if (this.polling) return;
    this.polling = true;
    try {
      const [telemetry, location, status] = await Promise.allSettled([
        this.api.getTelemetry(this.vin),
        this.api.getLocation(this.vin),
        this.api.getStatus(this.vin),
      ]);

      const results = [telemetry, location, status];
      const failed = results.filter((r) => r.status === 'rejected');
      if (failed.length === results.length) throw failed[0].reason;
      failed.forEach((r) => this.log('Deel van de gegevens niet opgehaald:', r.reason.message));

      const timestamps = [];
      if (telemetry.status === 'fulfilled') timestamps.push(await this._applyTelemetry(parseTelemetry(telemetry.value)));
      if (location.status === 'fulfilled') timestamps.push(await this._applyLocation(parseLocation(location.value)));
      if (status.status === 'fulfilled') timestamps.push(await this._applyStatus(parseStatus(status.value)));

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
    if (value === null || value === undefined) return undefined;
    const previous = this.getCapabilityValue(capability);
    if (previous === value) return undefined;
    await this.setCapabilityValue(capability, value).catch((err) => this.error(capability, err.message));
    return previous;
  }

  async _applyTelemetry({ odometer, fuelLevel, range, timestamp }) {
    const driver = this.driver;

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

  async _applyLocation({ latitude, longitude, address, timestamp }) {
    if (typeof latitude !== 'number') return null;

    await this._set('toyota_location', address || `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);
    await this.setStoreValue('location', { latitude, longitude });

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

  async _applyStatus({ locked, doorOpen, windowOpen, warnings, timestamp }) {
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
    const text = newest.toLocaleString('nl-NL', {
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
