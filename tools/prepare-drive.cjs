#!/usr/bin/env node
'use strict';
/* Companion command for the desktop wizard (a static web page cannot reach drives).
 *   node tools/prepare-drive.cjs list
 *   node tools/prepare-drive.cjs prepare --device disk4 --serial SERIAL --package DIR [--confirm "PHRASE"] [--eject]
 * macOS only. Without --confirm it asks you to type the phrase. Nothing is erased unless the device id and serial
 * both match, the drive passes every check, and the exact phrase is entered. */
const readline = require('node:readline');
const path = require('node:path');
const { parseArgs } = require('node:util');
const macos = require('../desktop-core/macos-adapter.cjs');
const safety = require('../desktop-core/drive-safety.cjs');
const flow = require('../desktop-core/prepare-flow.cjs');

function ask(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(function (resolve) { rl.question(prompt, function (answer) { rl.close(); resolve(answer); }); });
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { device: { type: 'string' }, serial: { type: 'string' }, package: { type: 'string' }, confirm: { type: 'string' }, eject: { type: 'boolean' } } });
  const command = positionals[0];
  if (command === 'list') {
    const rows = safety.listCandidates(await macos.create().listDevices());
    if (!rows.length) { console.log('No external USB drives found.'); }
    rows.forEach(function (row) { console.log((row.eligible ? 'ELIGIBLE   ' : 'NOT ELIGIBLE ') + flow.describeDevice(row.device) + (row.eligible ? '' : '  -- ' + row.reasons.join(' '))); });
  } else if (command === 'prepare') {
    if (!values.device || !values.serial || !values.package) { throw new Error('prepare needs --device, --serial and --package.'); }
    const adapter = macos.create({ authorizedErase: { deviceId: values.device, serial: values.serial } });
    const result = await flow.prepare({
      adapter: adapter, deviceId: values.device, serial: values.serial, packageDir: path.resolve(values.package),
      confirm: values.confirm !== undefined ? values.confirm : function () { return ask('> '); }, out: console.log
    });
    console.log(result.status.toUpperCase() + ': ' + result.message + (result.driveState ? ' (drive: ' + result.driveState + ')' : ''));
    if (result.status === 'ok' && values.eject) { await adapter.eject(values.device); console.log('Ejected ' + values.device + '.'); }
    process.exitCode = result.status === 'ok' ? 0 : 1;
  } else {
    console.log('Usage: prepare-drive.cjs list | prepare --device diskN --serial SERIAL --package DIR [--confirm PHRASE] [--eject]');
  }
}
main().catch(function (error) { console.error('prepare-drive: ' + error.message); process.exitCode = 1; });
