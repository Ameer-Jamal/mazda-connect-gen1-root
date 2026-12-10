'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const companion = require('../desktop-core/companion.cjs');
const { createImage } = require('./fixtures/disk-image-adapter.cjs');

const GIB = 1024 * 1024 * 1024;
const stick = { id: 'disk9', serial: 'SN9', vendor: 'v', model: 'Stick', sizeBytes: 16 * GIB, bus: 'usb', removable: true, internal: false, isSystem: false, readOnly: false };
const internal = { ...stick, id: 'disk8', serial: 'SN8', isSystem: true };
const PLAN = { generation: 'gen1', firmware: '70.00.100A', features: ['custom-launcher-placeholder'] };

const PORT = 4174;
const { PassThrough } = require('node:stream');

async function start(t, opts) {
  opts = opts || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'pkg'));
  fs.writeFileSync(path.join(root, 'pkg', 'a.txt'), 'alpha');
  const image = createImage(stick, opts.hooks);
  image.eject = async () => { image.calls.push('eject'); if (opts.failEject) { throw new Error('busy'); } };
  const devices = opts.devices || [stick, internal];
  image.listDevices = async () => { image.calls.push('list'); return devices; };
  const authorizations = [];
  const app = companion.create({ packageRoot: root, now: opts.now, createAdapter: (auth) => { authorizations.push(auth); return image; } });
  app.assumePort(PORT);
  const info = { port: PORT, origin: 'http://127.0.0.1:' + PORT, token: app.token };
  return { app, info, image, root, authorizations };
}

/* In-process request: no socket is opened (the sandbox forbids binding), so the handler runs against mock
 * request/response objects with the same fields it reads from a real connection. */
function request(s, options) {
  return new Promise((resolve) => {
    const body = options.body === undefined ? undefined : (typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    const headers = {};
    Object.keys(options.headers || {}).forEach((k) => { headers[k.toLowerCase()] = String(options.headers[k]); });
    if (body !== undefined && headers['content-length'] === undefined && headers['transfer-encoding'] === undefined) { headers['content-length'] = String(Buffer.byteLength(body)); }
    const req = new PassThrough();
    Object.assign(req, { headers, method: options.method || 'POST', url: options.path, socket: { remoteAddress: options.remote || '127.0.0.1' }, destroy() {} });
    const sent = { headers: {} };
    const res = {
      setHeader(k, v) { sent.headers[k.toLowerCase()] = v; },
      writeHead(status, h) { sent.status = status; Object.assign(sent.headers, h); },
      end(text) {
        let json = null; try { json = JSON.parse(text); } catch (e) { /* not json */ }
        resolve({ status: sent.status, text: text === undefined ? '' : String(text), json: json, headers: sent.headers });
      }
    };
    s.app.handle(req, res);
    if (body !== undefined) { req.write(body); }
    req.end();
  });
}
function api(s, endpoint, body, extra) {
  const headers = Object.assign({ Host: '127.0.0.1:' + s.info.port, Origin: s.info.origin, 'Content-Type': 'application/json', 'X-Companion-Token': s.info.token }, extra);
  return request(s, { path: endpoint, body: body, headers: headers });
}
const previewBody = (extra) => Object.assign({ plan: PLAN, deviceId: 'disk9', serial: 'SN9', package: 'pkg' }, extra);
const mutating = (image) => image.calls.filter((c) => c === 'erase' || c.indexOf('write:') === 0);

// Pick a real catalog id so tests do not depend on a guess.
const aio = require('../simulator/aio-catalog.js');
PLAN.features = [aio.features()[0].id];

test('wizard page is served with token and companion script, locked to loopback host', async (t) => {
  const s = await start(t);
  const ok = await request(s, { path: '/', method: 'GET', headers: { Host: '127.0.0.1:' + s.info.port } });
  assert.equal(ok.status, 200);
  assert.match(ok.text, /name="companion-token" content="[0-9a-f]{48}"/);
  assert.match(ok.text, /src="companion.js"/);
  assert.match(ok.text, /connect-src 'self'/);
  assert.equal((await request(s, { path: '/companion.js', method: 'GET', headers: { Host: 'localhost:' + s.info.port } })).status, 200);
  assert.equal((await request(s, { path: '/', method: 'GET', headers: { Host: 'evil.example:' + s.info.port } })).status, 403);
  assert.equal((await request(s, { path: '/js/run.js', method: 'GET', headers: { Host: '127.0.0.1:' + s.info.port } })).status, 404);
  assert.equal((await request(s, { path: '/', method: 'DELETE', headers: { Host: '127.0.0.1:' + s.info.port } })).status, 405);
  assert.throws(() => companion.create({ packageRoot: s.root, host: '0.0.0.0', createAdapter() {} }), /127\.0\.0\.1/);
});

test('request guards: origin, token, content type, method, size, framing', async (t) => {
  const s = await start(t);
  const host = '127.0.0.1:' + s.info.port;
  const good = { Host: host, Origin: s.info.origin, 'Content-Type': 'application/json', 'X-Companion-Token': s.info.token };
  const send = (headers, body, method) => request(s, { path: '/api/drives', method: method, body: body === undefined ? '{}' : body, headers: headers });
  assert.equal((await send(good)).status, 200);
  assert.equal((await send({ ...good, Origin: 'http://evil.example' })).status, 403);
  assert.equal((await send({ ...good, Origin: 'http://127.0.0.1:1' })).status, 403);
  const noOrigin = { ...good }; delete noOrigin.Origin;
  assert.equal((await send(noOrigin)).status, 403);
  assert.equal((await send({ ...good, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await send({ ...good, 'X-Companion-Token': 'wrong' })).status, 403);
  const noToken = { ...good }; delete noToken['X-Companion-Token'];
  assert.equal((await send(noToken)).status, 403);
  assert.equal((await send({ ...good, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await send(good, undefined, 'GET')).status, 405);
  assert.equal((await send({ ...good, Host: 'evil.example' })).status, 403);
  assert.equal((await send(good, 'x'.repeat(5000))).status, 413);
  assert.equal((await send(good, '{not json')).status, 400);
  assert.equal((await send({ ...good, 'Content-Length': '2', 'Transfer-Encoding': 'chunked' }, '{}')).status, 400);
  assert.equal((await send(good, '{"extra":1}')).status, 400);
  assert.equal((await api(s, '/api/unknown', {})).status, 404);
  assert.equal(mutating(s.image).length, 0);
});

test('drive list returns every device with its verdict and selects none', async (t) => {
  const s = await start(t);
  const r = await api(s, '/api/drives', {});
  assert.equal(r.json.drives.length, 2);
  assert.equal(r.json.drives.find((d) => d.id === 'disk9').eligible, true);
  assert.equal(r.json.drives.find((d) => d.id === 'disk8').eligible, false);
  assert.match(r.json.label, /Not car-ready/);
  assert.deepEqual((await api(s, '/api/packages', {})).json.packages, ['pkg']);
  assert.deepEqual(s.authorizations.filter(Boolean), []);
});

test('preview shows exact files, erase target and plan; confirmed prepare verifies, ejects and reports state', async (t) => {
  const s = await start(t);
  const p = await api(s, '/api/preview', previewBody());
  assert.equal(p.status, 200);
  assert.equal(p.json.erase.deviceId, 'disk9');
  assert.equal(p.json.drive.serial, 'SN9');
  assert.deepEqual(p.json.package.files.map((f) => [f.path, f.size]), [['a.txt', 5]]);
  assert.equal(p.json.plan.generation, 'gen1');
  assert.equal(p.json.plan.firmware, '70.00.100A');
  assert.equal(p.json.plan.features[0].id, PLAN.features[0]);
  assert.equal(mutating(s.image).length, 0, 'preview never erases');
  const r = await api(s, '/api/prepare', { previewId: p.json.previewId, plan: PLAN, confirmation: p.json.erase.phrase, eject: true });
  assert.equal(r.json.status, 'ok');
  assert.equal(r.json.driveState, 'written-verified');
  assert.equal(r.json.verifiedFiles, 1);
  assert.equal(r.json.ejected, 'ejected');
  assert.equal(s.image.files.get('a.txt').toString(), 'alpha');
  assert.deepEqual(s.authorizations.filter(Boolean), [{ deviceId: 'disk9', serial: 'SN9' }]);
  // preview is single-use
  const again = await api(s, '/api/prepare', { previewId: p.json.previewId, plan: PLAN, confirmation: p.json.erase.phrase, eject: false });
  assert.equal(again.status, 409);
});

test('eject failure is reported without hiding the verified write', async (t) => {
  const s = await start(t, { failEject: true });
  const p = await api(s, '/api/preview', previewBody());
  const r = await api(s, '/api/prepare', { previewId: p.json.previewId, plan: PLAN, confirmation: p.json.erase.phrase, eject: true });
  assert.equal(r.json.status, 'ok');
  assert.equal(r.json.ejected, 'eject-failed');
  assert.match(r.json.ejectMessage, /busy/);
});

test('write failure reports failed and an incomplete drive; no eject is attempted', async (t) => {
  const s = await start(t, { hooks: { failWrite: 'a.txt' } });
  const p = await api(s, '/api/preview', previewBody());
  const r = await api(s, '/api/prepare', { previewId: p.json.previewId, plan: PLAN, confirmation: p.json.erase.phrase, eject: true });
  assert.equal(r.json.status, 'failed');
  assert.equal(r.json.driveState, 'erased-incomplete');
  assert.equal(r.json.ejected, 'not-attempted');
  assert.ok(!s.image.calls.includes('eject'));
});

test('cancel, wrong phrase, stale or changed plan, and unknown preview cause zero erase/write calls', async (t) => {
  const s = await start(t);
  let p = await api(s, '/api/preview', previewBody());
  assert.equal((await api(s, '/api/cancel', {})).json.status, 'cancelled');
  assert.equal((await api(s, '/api/prepare', { previewId: p.json.previewId, plan: PLAN, confirmation: p.json.erase.phrase, eject: false })).status, 409);

  p = await api(s, '/api/preview', previewBody());
  const wrong = await api(s, '/api/prepare', { previewId: p.json.previewId, plan: PLAN, confirmation: 'ERASE', eject: false });
  assert.equal(wrong.json.status, 'rejected');
  assert.equal(wrong.json.driveState, 'untouched');

  p = await api(s, '/api/preview', previewBody());
  const other = aio.features()[1].id;
  const stale = await api(s, '/api/prepare', { previewId: p.json.previewId, plan: { ...PLAN, features: [PLAN.features[0], other] }, confirmation: p.json.erase.phrase, eject: false });
  assert.equal(stale.status, 409);
  assert.match(stale.json.message, /plan changed/);
  const firmware = await api(s, '/api/prepare', { previewId: p.json.previewId, plan: { ...PLAN, firmware: 'other' }, confirmation: p.json.erase.phrase, eject: false });
  assert.equal(firmware.status, 409);

  assert.equal((await api(s, '/api/prepare', { previewId: 'nope', plan: PLAN, confirmation: 'x', eject: false })).status, 409);
  assert.equal(mutating(s.image).length, 0);
});

test('cancel and a second preview cannot claim to stop an active erase', async (t) => {
  const s = await start(t);
  const p = await api(s, '/api/preview', previewBody());
  const erase = s.image.erase.bind(s.image);
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let release;
  s.image.erase = async (...args) => {
    await new Promise(resolve => { release = resolve; entered(); });
    return erase(...args);
  };
  const running = api(s, '/api/prepare', { previewId: p.json.previewId, plan: PLAN, confirmation: p.json.erase.phrase, eject: false });
  await started;
  const cancel = await api(s, '/api/cancel', {});
  assert.equal(cancel.status, 409);
  assert.match(cancel.json.message, /cannot undo/);
  assert.equal((await api(s, '/api/preview', previewBody())).status, 409);
  release();
  assert.equal((await running).json.driveState, 'written-verified');
});

test('package changed after preview is rejected before any erase', async (t) => {
  const s = await start(t);
  const p = await api(s, '/api/preview', previewBody());
  fs.writeFileSync(path.join(s.root, 'pkg', 'a.txt'), 'changed!');
  const r = await api(s, '/api/prepare', { previewId: p.json.previewId, plan: PLAN, confirmation: p.json.erase.phrase, eject: false });
  assert.equal(r.json.status, 'rejected');
  assert.match(r.json.message, /changed after the preview/);
  assert.equal(mutating(s.image).length, 0);
});

test('expired preview is refused', async (t) => {
  let now = 1000;
  const s = await start(t, { now: () => now });
  const p = await api(s, '/api/preview', previewBody());
  now += 11 * 60 * 1000;
  const r = await api(s, '/api/prepare', { previewId: p.json.previewId, plan: PLAN, confirmation: p.json.erase.phrase, eject: false });
  assert.equal(r.status, 409);
  assert.equal(mutating(s.image).length, 0);
});

test('malformed plans, unknown ids, wrong or missing drive identity are rejected at preview', async (t) => {
  const s = await start(t);
  const bad = [
    [{ plan: null }, 400], [{ plan: { ...PLAN, extra: 1 } }, 400], [{ plan: { generation: 'gen1', firmware: '' } }, 400],
    [{ plan: { ...PLAN, features: [] } }, 400], [{ plan: { ...PLAN, features: ['nope'] } }, 400],
    [{ plan: { ...PLAN, features: [PLAN.features[0], PLAN.features[0]] } }, 400], [{ plan: { ...PLAN, features: [1] } }, 400],
    [{ plan: { ...PLAN, generation: 'gen9' } }, 400], [{ plan: { ...PLAN, firmware: 5 } }, 400], [{ plan: { ...PLAN, firmware: 'a\nb' } }, 400],
    [{ deviceId: undefined }, 400], [{ deviceId: 'sda' }, 400], [{ serial: undefined }, 400], [{ serial: '' }, 400],
    [{ serial: 'OTHER' }, 409], [{ deviceId: 'disk1' }, 404], [{ deviceId: 'disk8', serial: 'SN8' }, 422],
    [{ package: undefined }, 400], [{ package: 'missing' }, 404], [{ extra: true }, 400]
  ];
  for (const [patch, status] of bad) {
    const r = await api(s, '/api/preview', previewBody(patch));
    assert.equal(r.status, status, JSON.stringify(patch) + ' -> ' + r.text);
  }
  assert.equal(mutating(s.image).length, 0);
});

test('package names that traverse, link out, or hide a symlink are rejected', async (t) => {
  const s = await start(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  fs.symlinkSync(outside, path.join(s.root, 'linked'));
  fs.mkdirSync(path.join(s.root, 'inner'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(s.root, 'inner', 'leak.txt'));
  fs.writeFileSync(path.join(s.root, 'file-not-dir'), 'x');
  for (const name of ['../x', '..', '.', '/etc', 'a/b', 'pkg/..', 'a\\b', '', 'linked', 'file-not-dir', '.hidden', 'x'.repeat(200)]) {
    const r = await api(s, '/api/preview', previewBody({ package: name }));
    assert.ok(r.status === 400 || r.status === 404, JSON.stringify(name) + ' -> ' + r.status);
  }
  const inner = await api(s, '/api/preview', previewBody({ package: 'inner' }));
  assert.equal(inner.status, 422);
  assert.match(inner.json.message, /link or special file/);
  assert.ok(!(await api(s, '/api/packages', {})).json.packages.includes('linked'));
  assert.equal(mutating(s.image).length, 0);
  assert.throws(() => companion.create({ packageRoot: path.join(s.root, 'linked'), createAdapter() {} }), /real directory/);
});

test('ineligible drive cannot be prepared even if the wizard names it', async (t) => {
  const s = await start(t, { devices: [stick, internal] });
  const r = await api(s, '/api/preview', previewBody({ deviceId: 'disk8', serial: 'SN8' }));
  assert.equal(r.status, 422);
  assert.match(r.json.message, /not eligible/);
  assert.equal(mutating(s.image).length, 0);
});

test('non-loopback peers are refused even with a valid Host', async (t) => {
  const s = await start(t);
  const r = await request(s, { path: '/', method: 'GET', remote: '192.168.1.5', headers: { Host: '127.0.0.1:' + PORT } });
  assert.equal(r.status, 403);
});

test('a real loopback socket works where the host allows binding', async (t) => {
  const s = await start(t);
  let info;
  try { info = await s.app.listen(0); } catch (error) { if (error.code === 'EPERM') { t.skip('binding is not permitted here'); return; } throw error; }
  t.after(() => s.app.close());
  assert.equal(s.app.server.address().address, '127.0.0.1');
  const status = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: info.port, path: '/' }, (res) => { res.resume(); resolve(res.statusCode); }));
  assert.equal(status, 200);
});
