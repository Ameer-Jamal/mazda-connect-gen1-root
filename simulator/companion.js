/* Companion panel. Active only when the local companion server injected its token. All server text is rendered with
 * textContent; nothing from the server or a package is ever parsed as HTML. */
(function () {
    'use strict';
    var meta = document.querySelector('meta[name="companion-token"]');
    if (!meta) { return; }
    var token = meta.getAttribute('content');
    document.querySelector('.intro .lede').textContent = 'Identify your system, explore AIO tweaks, and save a review plan. This local Mac companion can also copy and verify a package folder you provide on a USB drive. The chosen tweaks are not assembled into that package, and there are no in-car steps.';
    document.querySelector('.boundary strong').textContent = 'LOCAL USB FILE PREPARATION';
    document.querySelector('.boundary span').textContent = 'Drive selection and verification available · Vehicle installation unavailable';
    var usbStep = document.querySelector('.setup-progress .locked');
    usbStep.className = '';
    usbStep.querySelector('span').textContent = 'USB file copy';
    document.querySelector('[data-panel="4"] .eyebrow').textContent = 'LOCAL USB COMPANION';
    document.getElementById('remaining-title').textContent = 'Review a package and prepare a USB.';
    var plan = null;
    var drives = [];
    var packages = [];
    var chosenDrive = null;
    var chosenPackage = null;
    var current = null;
    var busy = false;
    var run = null;
    var host = document.querySelector('[data-panel="4"]');
    var section = document.createElement('section');
    section.className = 'companion';
    section.hidden = true;
    section.setAttribute('aria-labelledby', 'companion-title');
    host.insertBefore(section, host.querySelector('.remaining-stage'));

    function el(tag, text, attrs) {
        var node = document.createElement(tag);
        if (text !== undefined) { node.textContent = text; }
        Object.keys(attrs || {}).forEach(function (key) { node.setAttribute(key, attrs[key]); });
        return node;
    }
    function clear(node) { while (node.firstChild) { node.removeChild(node.firstChild); } }
    function call(endpoint, body) {
        return fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Companion-Token': token }, body: JSON.stringify(body || {}), credentials: 'same-origin', cache: 'no-store' })
            .then(function (response) { return response.json().then(function (data) { if (!response.ok) { throw new Error(data.message || 'Request failed.'); } return data; }); });
    }
    var status = el('p', '', { role: 'status', 'aria-live': 'polite', id: 'companion-status' });
    var heading = el('h3', 'Generic USB file preparation (local companion)', { id: 'companion-title' });
    var note = el('p', 'This erases the drive you pick and copies the files of a package folder you supply, then checks them byte for byte. Your tweak selections do not build or validate that package. It does not create installer software and is not car-ready: no vehicle qualification, no in-car steps.', { 'class': 'fine' });
    var planBox = el('p', '');
    var drivesBox = el('div');
    var packagesBox = el('div');
    var previewBox = el('div', undefined, { 'class': 'companion-preview' });
    var actions = el('div', undefined, { 'class': 'companion-actions' });
    [heading, note, planBox, drivesBox, packagesBox, actions, previewBox, status].forEach(function (node) { section.appendChild(node); });

    function say(text) { status.textContent = text; }
    function resetPreview(reason) {
        if (current) { call('/api/cancel', {}).catch(function () {}); }
        current = null; run = null; clear(previewBox);
        if (reason) { say(reason); }
    }
    function planBody() { return { generation: plan.generation, firmware: plan.firmware, features: plan.features }; }
    function sizeText(bytes) { return (Math.round(bytes / (1024 * 1024 * 1024) * 10) / 10) + ' GiB'; }
    function setBusy(value) {
        busy = value;
        Array.prototype.forEach.call(section.querySelectorAll('button'), function (x) { x.disabled = value; });
        syncConfirm();
    }

    function radioList(box, legend, items, onPick) {
        clear(box);
        var set = el('fieldset');
        set.appendChild(el('legend', legend));
        if (!items.length) { set.appendChild(el('p', 'None found.')); }
        items.forEach(function (item, index) {
            var label = el('label');
            var input = el('input', undefined, { type: 'radio', name: legend });
            input.disabled = !item.enabled;
            input.addEventListener('change', function () { onPick(index); });
            label.appendChild(input);
            label.appendChild(document.createTextNode(' ' + item.text));
            set.appendChild(label); set.appendChild(el('br'));
        });
        box.appendChild(set);
    }
    function renderChoices() {
        radioList(drivesBox, 'External USB drive', drives.map(function (d) {
            return { enabled: d.eligible, text: d.id + ' ' + (d.model || 'unknown model') + ', ' + sizeText(d.sizeBytes) + ', serial ' + (d.serial || 'none') + (d.eligible ? '' : ' (not eligible: ' + d.reasons.join(' ') + ')') };
        }), function (index) { chosenDrive = drives[index]; resetPreview(); });
        radioList(packagesBox, 'Package folder', packages.map(function (name) { return { enabled: true, text: name }; }), function (index) { chosenPackage = packages[index]; resetPreview(); });
    }
    function button(text, handler) {
        var b = el('button', text, { type: 'button' });
        b.addEventListener('click', function () {
            if (busy) { return; }
            setBusy(true);
            Promise.resolve().then(handler).catch(function (error) { say('Could not continue: ' + error.message); }).then(function () { setBusy(false); });
        });
        return b;
    }
    var typed = el('input', undefined, { type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '256', 'aria-label': 'Type the confirmation phrase' });
    var eject = el('input', undefined, { type: 'checkbox' });
    function syncConfirm() { if (run) { run.disabled = busy || !current || typed.value !== current.erase.phrase; } }
    typed.addEventListener('input', syncConfirm);

    actions.appendChild(button('Find external USB drives and packages', function () {
        chosenDrive = null; chosenPackage = null; resetPreview();
        return Promise.all([call('/api/drives'), call('/api/packages')]).then(function (r) {
            drives = r[0].drives; packages = r[1].packages; renderChoices();
            say(drives.length + ' external drive(s), ' + packages.length + ' package folder(s). Nothing is selected for you.');
        });
    }));
    actions.appendChild(button('Preview files and erase target', function () {
        if (!plan || !plan.features.length) { throw new Error('Choose features in the wizard first.'); }
        if (!chosenDrive || !chosenPackage) { throw new Error('Select one drive and one package folder.'); }
        return call('/api/preview', { plan: planBody(), deviceId: chosenDrive.id, serial: chosenDrive.serial, 'package': chosenPackage }).then(function (data) {
            current = data; showPreview(data); say('Review the preview. Nothing has been erased.');
        });
    }));
    actions.appendChild(button('Cancel', function () { resetPreview('Cancelled. Nothing was erased or written.'); }));

    function showPreview(data) {
        clear(previewBox);
        previewBox.appendChild(el('h4', 'Preview'));
        previewBox.appendChild(el('p', data.label));
        previewBox.appendChild(el('p', 'Wizard plan ' + data.plan.planId.slice(0, 12) + ' · generation ' + data.plan.generation + ' · firmware ' + (data.plan.firmware || 'not entered') + ' · ' + data.plan.finding));
        var features = el('ul');
        data.plan.features.forEach(function (f) { features.appendChild(el('li', f.name)); });
        previewBox.appendChild(features);
        previewBox.appendChild(el('p', 'ERASE TARGET: ' + data.drive.id + ' ' + (data.drive.model || 'unknown model') + ', ' + sizeText(data.drive.sizeBytes) + ', serial ' + data.drive.serial + '. Everything on it is erased.'));
        previewBox.appendChild(el('p', 'Package "' + data.package.name + '": ' + data.package.files.length + ' file(s), ' + data.package.totalBytes + ' bytes. Its contents have not been matched to the selected tweaks.'));
        var files = el('ul', undefined, { id: 'companion-files' });
        data.package.files.forEach(function (f) { files.appendChild(el('li', f.path + ' · ' + f.size + ' bytes · sha256 ' + f.sha256.slice(0, 12))); });
        previewBox.appendChild(files);
        previewBox.appendChild(el('p', 'To continue, type exactly: ' + data.erase.phrase));
        typed.value = ''; eject.checked = false;
        previewBox.appendChild(typed);
        var ejectLabel = el('label'); ejectLabel.appendChild(eject); ejectLabel.appendChild(document.createTextNode(' Eject after verification'));
        previewBox.appendChild(ejectLabel);
        run = button('Erase drive and write files', function () {
            return call('/api/prepare', { previewId: current.previewId, plan: planBody(), confirmation: typed.value, eject: eject.checked }).then(function (r) {
                current = null; run = null; clear(previewBox);
                var text = { ok: 'VERIFIED', rejected: 'REJECTED', failed: 'FAILED', cancelled: 'CANCELLED' }[r.status] || r.status;
                say(text + ': ' + r.message + ' Drive state: ' + r.driveState + '.' + (r.status === 'ok' ? ' Verified files: ' + r.verifiedFiles + '. Eject: ' + r.ejected + '.' + (r.ejectMessage ? ' ' + r.ejectMessage : '') : ''));
            });
        });
        run.className = 'primary';
        run.disabled = true;
        previewBox.appendChild(run);
    }

    document.addEventListener('setup-render', function (event) {
        var detail = event.detail;
        var key = JSON.stringify([detail.generation, detail.firmware, detail.features]);
        var changed = !plan || plan.key !== key;
        plan = { key: key, generation: detail.generation, firmware: detail.firmware, features: detail.features };
        section.hidden = detail.step !== 4;
        planBox.textContent = detail.features.length ? 'Current wizard plan: ' + detail.features.length + ' feature(s), generation ' + detail.generation + ', firmware ' + (detail.firmware || 'not entered') + '.' : 'No features chosen in the wizard.';
        if (changed && current) { resetPreview('The wizard plan changed. Preview again; nothing was erased or written.'); }
        document.querySelector('[data-panel="4"] .remaining-stage').hidden = true;
    });
}());
