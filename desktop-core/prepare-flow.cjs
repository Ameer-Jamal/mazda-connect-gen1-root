'use strict';
/* Orchestrates one USB preparation: pick the named drive, check it, load the package, build the erase plan,
 * require the typed confirmation, then prepare and verify. All device access goes through the adapter. */
const safety = require('./drive-safety.cjs');
const neo = require('./neo-adapter.cjs');

function describeDevice(device) {
  return device.id + ' ' + (device.model || 'unknown model') + ', ' + Math.round(device.sizeBytes / (1024 * 1024 * 1024) * 10) / 10 + ' GiB, serial ' + (device.serial || 'none');
}

/* options: adapter (needs listDevices), deviceId, serial, packageDir, confirm (string, or async function (phrase, plan) -> string), out (function) */
async function prepare(options) {
  const out = options.out || function () {};
  const devices = await options.adapter.listDevices();
  const device = devices.filter(function (d) { return d.id === options.deviceId; })[0];
  if (!device) { return { status: 'rejected', message: 'Drive ' + options.deviceId + ' was not found among external USB drives.' }; }
  if (!options.serial || device.serial !== options.serial) { return { status: 'rejected', message: 'Serial does not match: drive reports ' + (device.serial || 'none') + '.' }; }
  const verdict = safety.assessCandidate(device);
  if (!verdict.ok) { return { status: 'rejected', message: 'Drive not eligible: ' + verdict.reasons.join(' ') }; }
  var files;
  var plan;
  try {
    files = neo.loadPackageFromDirectory(options.packageDir);
    plan = safety.createErasePlan(device, files);
  } catch (error) { return { status: 'rejected', message: error.message }; }
  out('Drive:   ' + describeDevice(device));
  out('Package: ' + files.length + ' file(s), ' + plan.requiredBytes + ' bytes');
  plan.files.forEach(function (file) { out('  ' + file.path + '  ' + file.size + ' bytes  sha256 ' + file.sha256.slice(0, 12)); });
  out('This ERASES everything on ' + device.id + '. To continue, type exactly: ' + plan.phrase);
  const typed = typeof options.confirm === 'function' ? await options.confirm(plan.phrase, plan) : options.confirm;
  const result = await safety.prepareDrive(plan, files, typed, options.adapter, { onProgress: function (e) { out('  ' + e.step + (e.path ? ' ' + e.path : '')); } });
  return Object.assign({ plan: plan }, result);
}

module.exports = { prepare, describeDevice };
