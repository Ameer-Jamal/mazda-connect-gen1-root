'use strict';
/* Local companion for the guided wizard: serves the wizard on loopback and connects the current review plan to the
 * existing generic USB file preparation (prepare-flow). It prepares and verifies the files in a user-supplied package
 * directory. It generates no installer, MP3 metadata trick, AIO script or vehicle step, and says nothing about whether
 * a car will accept the drive. Device access goes only through the injected adapter factory. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const aio = require('../simulator/aio-catalog.js');
const safety = require('./drive-safety.cjs');
const neo = require('./neo-adapter.cjs');
const flow = require('./prepare-flow.cjs');
const preview = require('../tools/preview.cjs');

const MAX_BODY = 4096;
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const SIMULATOR = path.join(__dirname, '../simulator');
const LABEL = 'Generic USB file preparation only. Not car-ready: nothing here is qualified for any vehicle.';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex'); }

/* Strict plan intake. Only these three fields are accepted; ids must exist in the catalog; the plan identity is a hash
 * of the catalog-built plan, so the same wizard state always has the same id and any change produces a different one. */
function validatePlan(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) { throw new HttpError(400, 'Plan is malformed.'); }
  const keys = Object.keys(input).sort();
  if (keys.join(',') !== 'features,firmware,generation') { throw new HttpError(400, 'Plan must contain exactly generation, firmware and features.'); }
  const features = input.features;
  if (!Array.isArray(features) || !features.length || features.length > 64 || features.some(function (id) { return typeof id !== 'string' || id.length > 64; })) {
    throw new HttpError(400, 'Plan features are malformed.');
  }
  if (new Set(features).size !== features.length) { throw new HttpError(400, 'Plan features contain duplicates.'); }
  var plan;
  try { plan = aio.plan(features.slice().sort(), input.firmware, input.generation); }
  catch (error) { throw new HttpError(400, 'Plan rejected: ' + error.message); }
  if (/[\x00-\x1f\x7f]/.test(input.firmware)) { throw new HttpError(400, 'Plan firmware is malformed.'); }
  return { plan: plan, planId: sha256(JSON.stringify(plan)) };
}

function describePlan(validated) {
  return {
    planId: validated.planId,
    generation: validated.plan.generation,
    firmware: validated.plan.firmware,
    finding: validated.plan.finding,
    features: validated.plan.features.map(function (feature) { return { id: feature.id, name: feature.name }; })
  };
}

/* Package selection is a single directory name directly under the configured root. No path syntax, no links. */
function resolvePackage(root, name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/.test(name) || name.endsWith('.') || name.endsWith(' ')) {
    throw new HttpError(400, 'Package name is not a plain directory name.');
  }
  const full = path.join(root, name);
  var stat;
  try { stat = fs.lstatSync(full); } catch (error) { throw new HttpError(404, 'Package directory not found.'); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) { throw new HttpError(400, 'Package must be a real directory, not a link.'); }
  if (path.dirname(fs.realpathSync(full)) !== root) { throw new HttpError(400, 'Package is outside the package root.'); }
  return full;
}

function listPackages(root) {
  return fs.readdirSync(root).sort().filter(function (name) {
    try { const stat = fs.lstatSync(path.join(root, name)); return stat.isDirectory() && !stat.isSymbolicLink() && /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/.test(name); }
    catch (error) { return false; }
  });
}

function manifestDigest(files) { return sha256(JSON.stringify(files.map(function (f) { return [f.path, f.size, f.sha256]; }))); }

/* options: createAdapter(authorizedErase|null) -> adapter, packageRoot (existing directory) */
function create(options) {
  if (typeof options.createAdapter !== 'function') { throw new Error('createAdapter is required.'); }
  if (options.host !== undefined && options.host !== '127.0.0.1') { throw new Error('The companion binds to 127.0.0.1 only.'); }
  const rootStat = fs.lstatSync(options.packageRoot);
  if (!rootStat.isDirectory()) { throw new Error('Package root is not a real directory.'); }
  const packageRoot = fs.realpathSync(options.packageRoot);
  const token = crypto.randomBytes(24).toString('hex');
  const clock = options.now || Date.now;
  var port = 0;
  var pending = null;
  var busy = false;

  function allowedHosts() { return ['127.0.0.1:' + port, 'localhost:' + port]; }

  function guard(request) {
    const remote = request.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1') { throw new HttpError(403, 'Loopback clients only.'); }
    const host = request.headers.host;
    if (typeof host !== 'string' || allowedHosts().indexOf(host.toLowerCase()) === -1) { throw new HttpError(403, 'Unexpected Host header.'); }
    return host.toLowerCase();
  }

  function guardApi(request, host) {
    if (request.method !== 'POST') { throw new HttpError(405, 'POST only.'); }
    if (request.headers.origin !== 'http://' + host) { throw new HttpError(403, 'Cross-origin or missing Origin.'); }
    const site = request.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') { throw new HttpError(403, 'Cross-site request.'); }
    const given = String(request.headers['x-companion-token'] || '');
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { throw new HttpError(403, 'Missing or wrong companion token.'); }
    if (String(request.headers['content-type'] || '').toLowerCase() !== 'application/json') { throw new HttpError(415, 'Content-Type must be application/json.'); }
    if (request.headers['transfer-encoding'] !== undefined) { throw new HttpError(400, 'Chunked bodies are not accepted.'); }
    const length = request.headers['content-length'];
    if (!/^\d{1,6}$/.test(String(length))) { throw new HttpError(411, 'Content-Length required.'); }
    if (Number(length) > MAX_BODY) { throw new HttpError(413, 'Request too large.'); }
    return Number(length);
  }

  function readJson(request, length) {
    return new Promise(function (resolve, reject) {
      const chunks = [];
      var received = 0;
      request.on('data', function (chunk) {
        received += chunk.length;
        if (received > length || received > MAX_BODY) { reject(new HttpError(413, 'Request too large.')); request.destroy(); return; }
        chunks.push(chunk);
      });
      request.on('end', function () {
        if (received !== length) { reject(new HttpError(400, 'Body length mismatch.')); return; }
        try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(value); }
        catch (error) { reject(new HttpError(400, 'Body is not valid JSON.')); }
      });
      request.on('error', function () { reject(new HttpError(400, 'Request aborted.')); });
    });
  }

  function requireObject(body, allowed) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) { throw new HttpError(400, 'Body must be an object.'); }
    Object.keys(body).forEach(function (key) { if (allowed.indexOf(key) === -1) { throw new HttpError(400, 'Unknown field: ' + key); } });
  }

  async function drives() {
    const rows = safety.listCandidates(await options.createAdapter(null).listDevices());
    return {
      label: LABEL,
      drives: rows.map(function (row) {
        const d = row.device;
        return { id: d.id, serial: d.serial || '', vendor: d.vendor || '', model: d.model || '', sizeBytes: d.sizeBytes, eligible: row.eligible, reasons: row.reasons };
      })
    };
  }

  async function makePreview(body) {
    if (busy) { throw new HttpError(409, 'Preparation has already started. Wait for its result.'); }
    requireObject(body, ['plan', 'deviceId', 'serial', 'package']);
    const validated = validatePlan(body.plan);
    if (typeof body.deviceId !== 'string' || !/^disk[0-9]+$/.test(body.deviceId)) { throw new HttpError(400, 'Drive identity is missing or malformed.'); }
    if (typeof body.serial !== 'string' || !body.serial || body.serial.length > 128) { throw new HttpError(400, 'Drive serial is missing or malformed.'); }
    const packageDir = resolvePackage(packageRoot, body.package);
    const adapter = options.createAdapter(null);
    const device = (await adapter.listDevices()).filter(function (d) { return d.id === body.deviceId; })[0];
    if (!device) { throw new HttpError(404, 'Drive ' + body.deviceId + ' was not found among external USB drives.'); }
    if (!device.serial || device.serial !== body.serial) { throw new HttpError(409, 'Serial does not match the drive that is attached now.'); }
    const verdict = safety.assessCandidate(device);
    if (!verdict.ok) { throw new HttpError(422, 'Drive not eligible: ' + verdict.reasons.join(' ')); }
    var files;
    var erasePlan;
    try { files = neo.loadPackageFromDirectory(packageDir); erasePlan = safety.createErasePlan(device, files); }
    catch (error) { throw new HttpError(422, error.message); }
    const previewId = crypto.randomBytes(16).toString('hex');
    pending = {
      previewId: previewId, planId: validated.planId, deviceId: device.id, serial: device.serial, packageName: body.package,
      packageDir: packageDir, digest: manifestDigest(erasePlan.files), phrase: erasePlan.phrase, expires: clock() + PREVIEW_TTL_MS
    };
    return {
      label: LABEL,
      previewId: previewId,
      plan: describePlan(validated),
      drive: { id: device.id, serial: device.serial, vendor: device.vendor || '', model: device.model || '', sizeBytes: device.sizeBytes },
      package: { name: body.package, totalBytes: erasePlan.requiredBytes, files: erasePlan.files.map(function (f) { return { path: f.path, size: f.size, sha256: f.sha256 }; }) },
      erase: { deviceId: device.id, phrase: erasePlan.phrase }
    };
  }

  async function prepare(body) {
    requireObject(body, ['previewId', 'plan', 'confirmation', 'eject']);
    if (typeof body.previewId !== 'string' || typeof body.confirmation !== 'string' || body.confirmation.length > 256 || typeof body.eject !== 'boolean') { throw new HttpError(400, 'Prepare request is malformed.'); }
    const validated = validatePlan(body.plan);
    if (!pending || pending.previewId !== body.previewId) { throw new HttpError(409, 'No matching preview. Preview the drive and package again.'); }
    const job = pending;
    if (clock() > job.expires) { pending = null; throw new HttpError(409, 'Preview expired. Preview again.'); }
    if (validated.planId !== job.planId) { pending = null; throw new HttpError(409, 'The wizard plan changed after the preview. Nothing was erased or written.'); }
    if (busy) { throw new HttpError(409, 'Another preparation is running.'); }
    pending = null;
    busy = true;
    try {
      var changed = false;
      const adapter = options.createAdapter({ deviceId: job.deviceId, serial: job.serial });
      const result = await flow.prepare({
        adapter: adapter, deviceId: job.deviceId, serial: job.serial, packageDir: job.packageDir,
        confirm: function (phrase, plan) {
          if (phrase !== job.phrase || manifestDigest(plan.files) !== job.digest) { changed = true; return ''; }
          return body.confirmation;
        }
      });
      if (changed) { return { status: 'rejected', driveState: 'untouched', message: 'The package or drive changed after the preview. Nothing was erased or written.', ejected: 'not-attempted' }; }
      const out = { status: result.status, driveState: result.driveState || 'untouched', message: result.message, ejected: 'not-attempted' };
      if (result.status === 'ok') {
        out.verifiedFiles = result.plan.files.length;
        if (body.eject) {
          try { await adapter.eject(job.deviceId); out.ejected = 'ejected'; }
          catch (error) { out.ejected = 'eject-failed'; out.ejectMessage = 'Eject failed: ' + (error && error.message) + ' Files were verified; eject the drive yourself before removing it.'; }
        }
      }
      return out;
    } finally { busy = false; }
  }

  function json(response, status, value) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(value));
  }

  async function handle(request, response) {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors 'none'");
    try {
      const host = guard(request);
      var pathname;
      try { pathname = new URL(request.url, 'http://localhost').pathname; } catch (error) { throw new HttpError(400, 'Invalid request target.'); }
      if (pathname.indexOf('/api/') === 0) {
        const length = guardApi(request, host);
        const routes = { '/api/drives': 'drives', '/api/packages': 'packages', '/api/preview': 'preview', '/api/prepare': 'prepare', '/api/cancel': 'cancel' };
        if (!Object.hasOwn(routes, pathname)) { throw new HttpError(404, 'Unknown endpoint.'); }
        const body = await readJson(request, length);
        const route = routes[pathname];
        if (route === 'drives') { requireObject(body, []); return json(response, 200, await drives()); }
        if (route === 'packages') { requireObject(body, []); return json(response, 200, { label: LABEL, packages: listPackages(packageRoot) }); }
        if (route === 'preview') { return json(response, 200, await makePreview(body)); }
        if (route === 'prepare') { return json(response, 200, await prepare(body)); }
        requireObject(body, []);
        if (busy) { throw new HttpError(409, 'Preparation has already started. Cancelling a preview cannot undo a command already sent.'); }
        pending = null;
        return json(response, 200, { status: 'cancelled', message: 'Preview discarded. Nothing was erased or written.' });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') { throw new HttpError(405, 'Method not allowed.'); }
      const isWizard = pathname === '/' || pathname === '/index.html' || pathname === '/setup.html';
      const asset = pathname === '/companion.js' ? ['companion.js', 'text/javascript; charset=utf-8'] : (Object.hasOwn(preview.assets, pathname) ? preview.assets[pathname] : null);
      if (!asset) { throw new HttpError(404, 'Not found.'); }
      var bytes = fs.readFileSync(path.join(SIMULATOR, asset[0]));
      if (isWizard) {
        const html = bytes.toString('utf8')
          .replace("connect-src 'none'", "connect-src 'self'")
          .replace('</head>', '  <meta name="companion-token" content="' + token + '">\n  <script defer src="companion.js"></script>\n</head>');
        bytes = Buffer.from(html);
      }
      response.writeHead(200, { 'Content-Type': asset[1] });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      json(response, status, { status: 'error', message: error instanceof HttpError ? error.message : 'Internal error.' });
    }
  }

  const server = http.createServer(function (request, response) { handle(request, response); });
  server.maxHeadersCount = 50;
  server.requestTimeout = 30000;
  return {
    server: server,
    token: token,
    handle: handle,
    assumePort: function (value) { port = value; },
    listen: function (listenPort) {
      return new Promise(function (resolve, reject) {
        server.once('error', reject);
        server.listen(listenPort || 0, '127.0.0.1', function () { port = server.address().port; resolve({ port: port, origin: 'http://127.0.0.1:' + port, token: token }); });
      });
    },
    close: function () { return new Promise(function (resolve) { server.close(resolve); if (server.closeAllConnections) { server.closeAllConnections(); } }); }
  };
}

module.exports = { create, validatePlan, resolvePackage, LABEL, MAX_BODY };
