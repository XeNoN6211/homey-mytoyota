'use strict';

const Homey = require('homey');

class MyToyotaApp extends Homey.App {

  async onInit() {
    const flow = this.homey.flow;

    flow.getConditionCard('is_locked')
      .registerRunListener(({ device }) => device.getCapabilityValue('toyota_locked') === true);

    flow.getConditionCard('is_at_home')
      .registerRunListener(({ device }) => device.getCapabilityValue('toyota_at_home') === true);

    flow.getConditionCard('fuel_below')
      .registerRunListener(({ device, percent }) => {
        const value = device.getCapabilityValue('toyota_fuel_level');
        return typeof value === 'number' && value < percent;
      });

    flow.getConditionCard('range_below')
      .registerRunListener(({ device, km }) => {
        const value = device.getCapabilityValue('toyota_range');
        return typeof value === 'number' && value < km;
      });

    flow.getConditionCard('is_charging')
      .registerRunListener(({ device }) => device.getCapabilityValue('ev_charging_state') === 'plugged_in_charging');

    flow.getConditionCard('is_plugged_in')
      .registerRunListener(({ device }) => {
        const state = device.getCapabilityValue('ev_charging_state');
        return typeof state === 'string' && state.startsWith('plugged_in');
      });

    flow.getConditionCard('battery_below')
      .registerRunListener(({ device, percent }) => {
        const value = device.getCapabilityValue('measure_battery');
        return typeof value === 'number' && value < percent;
      });

    flow.getActionCard('refresh')
      .registerRunListener(async ({ device }) => {
        await device.poll({ throwErrors: true });
      });

    this.log('MyToyota is gestart');
  }

}

module.exports = MyToyotaApp;
