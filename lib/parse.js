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
  toKm, parseTelemetry, parseLocation, parseStatus, distanceMeters,
};
