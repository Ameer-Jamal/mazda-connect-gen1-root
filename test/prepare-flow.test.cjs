'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const flow = require('../desktop-core/prepare-flow.cjs');
const { createImage } = require('./fixtures/disk-image-adapter.cjs');

const GIB = 1024 * 1024 * 1024;
const stick = { id: 'disk9', serial: 'SN9', vendor: 'v', model: 'Stick', sizeBytes: 16 * GIB, bus: 'usb', removable: true, internal: false, isSystem: false, readOnly: false };
function setup(devices, hooks) {
  const image = createImage(stick, hooks);
  image.listDevices = async () => devices;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha');
  return { image, dir };
}
const base = (s, extra) => Object.assign({ adapter: s.image, deviceId: 'disk9', serial: 'SN9', packageDir: s.dir }, extra);

test('typed confirmation from a prompt function completes the run and prints the plan', async () => {
  const s = setup([stick]);
  const lines = [];
  const result = await flow.prepare(base(s, { confirm: async (phrase) => phrase, out: (l) => lines.push(l) }));
  assert.equal(result.status, 'ok');
  assert.ok(lines.some((l) => l.indexOf('ERASES') !== -1 && l.indexOf('SN9') !== -1));
  assert.equal(s.image.files.get('a.txt').toString(), 'alpha');
});

test('unknown drive, serial mismatch, ineligible drive and bad package never reach erase', async () => {
  const cases = [
    [setup([stick]), { deviceId: 'disk1' }, /not found/],
    [setup([stick]), { serial: 'OTHER' }, /Serial does not match/],
    [setup([stick]), { serial: '' }, /Serial does not match/],
    [setup([{ ...stick, isSystem: true }]), {}, /not eligible/],
    [setup([stick]), { packageDir: fs.mkdtempSync(path.join(os.tmpdir(), 'empty-')) }, /empty/]
  ];
  for (const [s, extra, pattern] of cases) {
    const result = await flow.prepare(base(s, Object.assign({ confirm: 'x' }, extra)));
    assert.equal(result.status, 'rejected');
    assert.match(result.message, pattern);
    assert.ok(!s.image.calls.includes('erase'));
  }
});

test('wrong or empty typed confirmation leaves the drive untouched', async () => {
  for (const typed of ['', 'yes', 'erase']) {
    const s = setup([stick]);
    const result = await flow.prepare(base(s, { confirm: typed }));
    assert.equal(result.status, 'rejected');
    assert.equal(result.driveState, 'untouched');
    assert.ok(!s.image.calls.includes('erase'));
  }
});
