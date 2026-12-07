'use strict';

const Homey = require('homey');
const { ToyotaApi } = require('../../lib/ToyotaApi');
const { vehicleInfo } = require('../../lib/parse');

class ToyotaDriver extends Homey.Driver {

  async onInit() {
    this.triggers = {};
    for (const id of [
      'fuel_level_changed', 'range_changed', 'odometer_changed',
      'car_locked', 'car_unlocked', 'arrived_home', 'left_home', 'warning_appeared',
      'battery_level_changed', 'charging_started', 'charging_stopped', 'plugged_in', 'unplugged',
    ]) {
      this.triggers[id] = this.homey.flow.getDeviceTriggerCard(id);
    }
  }

  trigger(id, device, tokens = {}) {
    return this.triggers[id].trigger(device, tokens).catch((err) => this.error(`Trigger ${id} mislukt:`, err.message));
  }

  async onPair(session) {
    let api = null;
    let credentials = null;

    session.setHandler('login', async ({ username, password }) => {
      api = new ToyotaApi({ username: username.trim(), password, log: this.log.bind(this) });
      await api.login(); // throws a readable error on failure
      credentials = { username: username.trim(), password };
      return true;
    });

    session.setHandler('list_devices', async () => {
      const vehicles = await api.getVehicles();
      if (vehicles.length === 0) {
        throw new Error(this.homey.__('pair.no_vehicles'));
      }
      return vehicles
        .filter((v) => v.vin)
        .map((v) => ({
          name: v.nickName || v.modelName || v.carlineName || 'Toyota',
          data: { id: v.vin },
          store: {
            username: credentials.username,
            password: credentials.password,
            tokens: api.tokens,
            vehicle: vehicleInfo(v),
          },
          settings: {
            vin: v.vin,
            model: [v.modelName || v.carlineName, v.modelYear].filter(Boolean).join(' '),
          },
        }));
    });
  }

  async onRepair(session, device) {
    session.setHandler('login', async ({ username, password }) => {
      const api = new ToyotaApi({ username: username.trim(), password, log: this.log.bind(this) });
      await api.login();
      const vehicles = await api.getVehicles();
      const vehicle = vehicles.find((v) => v.vin === device.getData().id);
      if (!vehicle) {
        throw new Error(this.homey.__('pair.vehicle_not_in_account'));
      }
      await device.updateCredentials({
        username: username.trim(), password, tokens: api.tokens, vehicle: vehicleInfo(vehicle),
      });
      return true;
    });
  }

}

module.exports = ToyotaDriver;
