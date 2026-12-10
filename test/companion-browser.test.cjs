'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const companion = require('../desktop-core/companion.cjs');
const { createImage } = require('./fixtures/disk-image-adapter.cjs');

test('local wizard previews and verifies a fixture package through the browser', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mazda-companion-browser-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'inert-package'));
  fs.writeFileSync(path.join(root, 'inert-package', 'readme.txt'), 'fixture only');
  const device = { id: 'disk9', serial: 'TEST9', vendor: 'Test', model: 'Fixture stick', sizeBytes: 16 * 1024 ** 3,
    bus: 'usb', removable: true, internal: false, isSystem: false, readOnly: false };
  const image = createImage(device);
  image.listDevices = async () => [device];
  image.eject = async () => {};
  const app = companion.create({ packageRoot: root, createAdapter: () => image });
  const info = await app.listen(0);
  t.after(() => app.close());
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ acceptDownloads: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(info.origin);

  await page.getByLabel('Infotainment generation').selectOption('gen1');
  await page.getByLabel('Full OS version').fill('74.00.230 NA N');
  const firmwareConfirmation = page.getByRole('checkbox', { name: "I checked this OS version on my car's screen." });
  if (await firmwareConfirmation.count()) await firmwareConfirmation.check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Album art layout / hide art', exact: true }).check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('checkbox', { name: /I understand the download is a review plan/ }).check();
  await page.getByRole('button', { name: 'Continue to plan download' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download review plan (.json)' }).click();
  await download;
  await page.getByRole('button', { name: 'See remaining installation stages' }).click();

  await page.getByRole('button', { name: 'Find external USB drives and packages' }).click();
  await page.getByRole('radio', { name: /disk9.*TEST9/ }).check();
  await page.getByRole('radio', { name: 'inert-package' }).check();
  await page.getByRole('button', { name: 'Preview files and erase target' }).click();
  const preview = page.locator('.companion');
  await page.locator('#companion-files').waitFor();
  assert.match(await preview.innerText(), /74\.00\.230 NA N/);
  assert.match(await preview.innerText(), /readme\.txt/);
  assert.match(await preview.innerText(), /not been matched to the selected tweaks/);
  if (process.env.SCREENSHOT_DIR) {
    fs.mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, 'companion-preview.png'), fullPage: true });
  }
  assert.equal(image.calls.filter(call => call === 'erase').length, 0);
  const phrase = (await preview.innerText()).match(/ERASE TEST9 16GiB/)[0];
  await page.getByRole('textbox', { name: 'Type the confirmation phrase' }).fill(phrase);
  await page.getByRole('button', { name: 'Erase drive and write files' }).click();
  await page.locator('#companion-status').getByText(/VERIFIED:/).waitFor();
  assert.match(await page.locator('#companion-status').innerText(), /VERIFIED:.*written-verified/);
  assert.equal(image.files.get('readme.txt').toString(), 'fixture only');
  assert.equal(image.calls.filter(call => call === 'erase').length, 1);
  assert.deepEqual(errors, []);
});
