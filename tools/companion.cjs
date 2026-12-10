#!/usr/bin/env node
'use strict';
/* Starts the wizard on 127.0.0.1 with the generic USB file-preparation panel (macOS only).
 *   node tools/companion.cjs --package-root DIR [--port 4174]
 * Each directory directly under DIR is offered as a package. Nothing is selected for you and nothing is erased
 * until you preview, type the exact confirmation phrase and press the erase button. */
const path = require('node:path');
const { parseArgs } = require('node:util');
const macos = require('../desktop-core/macos-adapter.cjs');
const companion = require('../desktop-core/companion.cjs');

async function main() {
  const { values } = parseArgs({ options: { 'package-root': { type: 'string' }, port: { type: 'string' } } });
  if (!values['package-root']) { throw new Error('--package-root DIR is required.'); }
  const port = values.port === undefined ? 4174 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) { throw new Error('Invalid --port.'); }
  const app = companion.create({ packageRoot: path.resolve(values['package-root']), createAdapter: function (authorized) { return macos.create(authorized ? { authorizedErase: authorized } : {}); } });
  const info = await app.listen(port);
  console.log('Companion: ' + info.origin + ' (loopback only). Generic USB file preparation; not car-ready.');
}
main().catch(function (error) { console.error('companion: ' + error.message); process.exitCode = 1; });
