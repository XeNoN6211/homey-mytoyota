'use strict';

// Turns raw Toyota API payloads into plain values for Homey capabilities.

const MI_TO_KM = 1.60934;

function toKm(unitValue) {
  if (!unitValue || typeof unitValue.value !== 'number') return null;
  const unit = String(unitValue.unit || 'km').toLowerCase();
  const km = unit.startsWith('mi') ? unitValue.value * MI_TO_KM : unitValue.value;
  return Math.round(km);
}

function tristate(value, trueValues, falseValues) {
  if (typeof value !== 'string') return null;
  const v = value.toLowerCase();
  if (trueValues.includes(v)) return true;
  if (falseValues.includes(v)) return false;
  return null;
}

const isOpen = (state) => tristate(state && state.status, ['open'], ['close', 'closed']);
const isLocked = (state) => tristate(state && state.status, ['locked'], ['unlocked']);

/** Combine several tri-state values: any true → true, all known false → false, else null. */
function anyTrue(values) {
  const known = values.filter((v) => v !== null);
  if (known.some((v) => v === true)) return true;
  if (known.length === 0) return null;
  return false;
}

function parseTelemetry(t) {
  if (!t) return {};
  return {
    odometer: toKm(t.odometer),
    fuelLevel: typeof t.fuelLevel === 'number' ? t.fuelLevel : null,
    range: toKm(t.distanceToEmpty),
    timestamp: t.timestamp || null,
  };
}

function parseLocation(l) {
  const loc = l && l.vehicleLocation;
  if (!loc || typeof loc.latitude !== 'number' || typeof loc.longitude !== 'number') return {};
  return {
    latitude: loc.latitude,
    longitude: loc.longitude,
    address: loc.displayName || null,
    timestamp: loc.locationAcquisitionDatetime || l.lastTimestamp || null,
  };
}

function parseStatus(s) {
  if (!s) return {};
  const doors = s.doors || {};
  const windows = s.windows || {};
  const doorKeys = ['driver', 'passenger', 'rearLeft', 'rearRight', 'rearBack'];

  const lockStates = doorKeys.map((k) => isLocked(doors[k] && doors[k].lockStatus));
  const knownLocks = lockStates.filter((v) => v !== null);
  let locked = null;
  if (knownLocks.length > 0) locked = knownLocks.every((v) => v === true);

  const doorOpen = anyTrue([...doorKeys, 'hood'].map((k) => isOpen(doors[k] && doors[k].openStatus)));
  const windowOpen = anyTrue(['driver', 'passenger', 'rearLeft', 'rearRight'].map((k) => isOpen(windows[k])));

  return {
    locked,
    doorOpen,
    windowOpen,
    warnings: typeof s.overallWarningCounts === 'number' ? s.overallWarningCounts : null,
    timestamp: s.lastUpdateTimestamp || null,
  };
}

// Toyota sends 65535-like placeholders for remainingChargeTime when not charging.
const MAX_PLAUSIBLE_CHARGE_MINUTES = 1440;

/**
 * Map Toyota's chargingStatus to Homey's ev_charging_state.
 * Known values: "none", "charging", "chargeComplete"; others are guessed by keyword.
 */
function chargingState(status) {
  if (typeof status !== 'string' || status === '') return null;
  const s = status.toLowerCase();
  if (s.includes('complete') || s.includes('finish') || s === 'full') return 'plugged_in';
  if (s.includes('pause') || s.includes('wait') || s.includes('timer') || s.includes('schedul')) return 'plugged_in_paused';
  if (s.includes('discharg')) return 'plugged_in_discharging';
  if (s.includes('charging')) return 'plugged_in_charging';
  if (s.includes('unplug') || s.includes('disconnect') || s === 'none' || s === 'off') return 'plugged_out';
  if (s.includes('plug') || s.includes('connect')) return 'plugged_in';
  return null;
}

function parseElectric(e) {
  if (!e) return {};
  const status = typeof e.chargingStatus === 'string' ? e.chargingStatus : null;
  let remaining = typeof e.remainingChargeTime === 'number' ? e.remainingChargeTime : null;
  if (remaining !== null && remaining > MAX_PLAUSIBLE_CHARGE_MINUTES && status !== 'charging') remaining = null;
  const state = chargingState(status);
  // Not charging (and we know it): nothing left to charge.
  if (state !== null && state !== 'plugged_in_charging') remaining = 0;
  return {
    batteryLevel: typeof e.batteryLevel === 'number' ? e.batteryLevel : null,
    evRange: toKm(e.evRange),
    chargingState: state,
    chargingStatusRaw: status,
    remainingChargeTime: remaining,
    timestamp: e.lastUpdateTimestamp || null,
  };
}

/**
 * Determine the powertrain from the vehicle list entry (same rules as pytoyoda).
 * Returns 'ev', 'phev', 'hybrid' or 'fuel', plus which endpoints the car supports.
 */
function vehicleInfo(v) {
  const ext = (v && v.extendedCapabilities) || {};
  const features = (v && v.features) || {};
  const fuelType = v && v.fuelType;
  let powertrain = 'fuel';
  if (fuelType === 'E') powertrain = 'ev';
  else if (fuelType === 'I') powertrain = 'phev';
  else if (fuelType === 'B') powertrain = 'hybrid';
  else if (v && v.evVehicle === true) powertrain = 'ev';

  // undefined = unknown → we just try the endpoint; only an explicit false skips it.
  const flag = (...values) => (values.some((x) => x === true) ? true : values.every((x) => x === false) ? false : null);

  return {
    powertrain,
    fuelType: fuelType || null,
    electric: powertrain === 'ev' || powertrain === 'phev' || ext.econnectVehicleStatusCapable === true || Boolean(v && v.evVehicle === true),
    location: flag(ext.lastParkedCapable, features.lastParked),
    telemetry: flag(ext.telemetryCapable),
    status: flag(ext.vehicleStatus),
  };
}

/** Haversine distance in metres. */
function distanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

module.exports = {
  toKm, parseTelemetry, parseLocation, parseStatus, parseElectric, chargingState, vehicleInfo, distanceMeters,
};
