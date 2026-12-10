(function () {
    'use strict';
    var model = ConnectLabSetup.create();
    var fields = ['generation', 'model', 'year', 'firmware', 'region', 'market'];
    var titles = ['identify-title', 'choose-title', 'review-title', 'save-title', 'remaining-title'];
    var search = document.getElementById('setup-search');
    var category = document.getElementById('setup-category');
    var grid = document.getElementById('setup-features');
    var lastStep = -1;
    function showError(error) { document.getElementById('setup-message').textContent = 'Could not continue: ' + error.message; }
    function readTarget() {
        var target = {};
        fields.forEach(function (field) { target[field] = document.getElementById('setup-' + field).value; });
        return target;
    }
    var importInput = document.getElementById('setup-import');
    var importToken = 0;
    function writeTarget(target) {
        fields.forEach(function (field) { document.getElementById('setup-' + field).value = target[field]; });
        document.getElementById('setup-firmware-confirm').checked = false;
    }
    function choices() {
        var selected = model.snapshot().selected;
        var query = search.value.trim().toLowerCase();
        var visible = ConnectLabAIO.features().filter(function (feature) {
            return (category.value === 'all' || category.value === feature.category) &&
                (feature.name + ' ' + feature.summary + ' ' + feature.note).toLowerCase().indexOf(query) !== -1;
        });
        while (grid.firstChild) { grid.removeChild(grid.firstChild); }
        visible.forEach(function (feature) {
            var card = document.createElement('article');
            var label = document.createElement('label');
            var input = document.createElement('input');
            var title = document.createElement('strong');
            var group = document.createElement('span');
            var description = document.createElement('p');
            var note = document.createElement('p');
            var link = document.createElement('a');
            card.className = 'aio-card';
            group.className = 'eyebrow';
            group.textContent = feature.category;
            input.type = 'checkbox';
            input.checked = selected.indexOf(feature.id) !== -1;
            input.addEventListener('change', function () {
                try { model.select(feature.id, input.checked); render(); }
                catch (error) { showError(error); }
            });
            title.textContent = feature.name;
            description.textContent = feature.summary;
            note.className = 'fine';
            note.textContent = feature.note;
            link.href = ConnectLabAIO.sourceUrl(feature.path);
            link.textContent = 'Read source: ' + feature.name;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            label.appendChild(input); label.appendChild(title);
            card.appendChild(group); card.appendChild(label); card.appendChild(description); card.appendChild(note); card.appendChild(link);
            grid.appendChild(card);
        });
        document.getElementById('setup-results').textContent = visible.length + ' of 24 features shown. Filtering keeps your selections.';
    }
    function review(snapshot) {
        var summary = document.getElementById('setup-summary');
        var list = document.getElementById('setup-selected');
        while (summary.firstChild) { summary.removeChild(summary.firstChild); }
        fields.forEach(function (field) {
            var term = document.createElement('dt');
            var value = document.createElement('dd');
            var names = { generation: 'Generation', model: 'Model / trim', year: 'Year', firmware: 'Full OS version', region: 'Firmware region', market: 'Vehicle market' };
            term.textContent = names[field];
            value.textContent = snapshot.target[field] || 'Unknown';
            if (field === 'generation') { value.textContent = { unknown: 'Not confirmed', gen1: 'Gen 1 / MZD Connect', gen2: 'Gen 2' }[snapshot.target[field]]; }
            summary.appendChild(term); summary.appendChild(value);
        });
        document.getElementById('setup-finding').textContent = snapshot.plan.finding;
        while (list.firstChild) { list.removeChild(list.firstChild); }
        snapshot.plan.features.forEach(function (feature) {
            var item = document.createElement('li');
            var name = document.createElement('strong');
            var note = document.createElement('small');
            name.textContent = feature.name;
            note.textContent = feature.note;
            item.appendChild(name); item.appendChild(note); list.appendChild(item);
        });
        document.getElementById('setup-ack').checked = snapshot.acknowledged;
    }
    function render() {
        var snapshot = model.snapshot();
        var changed = snapshot.step !== lastStep;
        Array.prototype.forEach.call(document.querySelectorAll('[data-panel]'), function (panel) { panel.hidden = Number(panel.getAttribute('data-panel')) !== snapshot.step; });
        Array.prototype.forEach.call(document.querySelectorAll('[data-step]'), function (item) {
            if (Number(item.getAttribute('data-step')) === snapshot.step) { item.setAttribute('aria-current', 'step'); }
            else { item.removeAttribute('aria-current'); }
        });
        document.getElementById('setup-count').textContent = snapshot.selected.length + ' selected · review plan only';
        document.getElementById('setup-message').textContent = snapshot.message;
        document.getElementById('setup-back').disabled = snapshot.step === 0;
        document.getElementById('setup-next').hidden = snapshot.step === 4;
        document.getElementById('setup-next').textContent = snapshot.step === 2 ? 'Continue to plan download' : snapshot.step === 3 ? 'See remaining installation stages' : 'Continue';
        review(snapshot);
        if (changed && snapshot.step === 1) { choices(); }
        if (changed && lastStep !== -1) { document.getElementById(titles[snapshot.step]).focus(); }
        if (changed && lastStep === 0) {
            importToken += 1;
            importInput.value = '';
        }
        lastStep = snapshot.step;
        document.dispatchEvent(new CustomEvent('setup-render', { detail: { step: snapshot.step, generation: snapshot.target.generation, firmware: snapshot.target.firmware, features: snapshot.selected.slice() } }));
    }
    document.getElementById('setup-target').addEventListener('submit', function (event) { event.preventDefault(); });
    document.getElementById('setup-firmware').addEventListener('input', function () { document.getElementById('setup-firmware-confirm').checked = false; });
    document.getElementById('setup-next').addEventListener('click', function () {
        try {
            if (model.snapshot().step === 0) {
                var target = readTarget();
                model.setTarget(target);
                if (target.firmware && !document.getElementById('setup-firmware-confirm').checked) {
                    throw new Error('Check the OS version on your car and confirm it here, or clear the field if unknown.');
                }
            }
            model.next(); render();
        } catch (error) { showError(error); }
    });
    document.getElementById('setup-back').addEventListener('click', function () { model.back(); render(); });
    search.addEventListener('input', choices);
    category.addEventListener('change', choices);
    document.getElementById('setup-ack').addEventListener('change', function () { model.acknowledge(this.checked); render(); });
    function importFailed(error) {
        document.getElementById('setup-message').textContent = 'Could not import plan: ' + error.message + ' Your current entries were not changed.';
        importInput.value = '';
        importInput.focus();
    }
    importInput.addEventListener('change', function () {
        var file = importInput.files && importInput.files[0];
        var token = importToken += 1;
        if (!file) { return; }
        if (file.size > ConnectLabSetup.maxImportBytes) { importFailed(new Error('Plan file is larger than 64 KB.')); return; }
        if (typeof window.FileReader !== 'function') { importFailed(new Error('This browser cannot read local files. Use a current desktop browser.')); return; }
        var reader = new FileReader();
        reader.onload = function () {
            if (token !== importToken) { return; }
            try {
                writeTarget(model.importPlan(reader.result).target);
                importInput.value = '';
                render();
            } catch (error) { importFailed(error); }
        };
        reader.onerror = function () { if (token === importToken) { importFailed(new Error('The plan file could not be read.')); } };
        try { reader.readAsText(file); } catch (error) { importFailed(error); }
    });
    document.getElementById('setup-download').addEventListener('click', function () {
        var url;
        var link;
        try {
            var plan = model.exportPlan();
            if (!window.URL || typeof window.URL.createObjectURL !== 'function' || typeof window.Blob !== 'function') {
                throw new Error('This browser cannot create the plan download. Use a current desktop browser.');
            }
            url = window.URL.createObjectURL(new Blob([JSON.stringify(plan, null, 2) + '\n'], { type: 'application/json' }));
            link = document.createElement('a');
            link.href = url; link.download = 'mazda-connect-review-plan.json';
            document.body.appendChild(link); link.click();
            model.markDownloadRequested(); render();
        } catch (error) { showError(error); }
        finally {
            if (link && link.parentNode) { link.parentNode.removeChild(link); }
            if (url) { window.setTimeout(function () { window.URL.revokeObjectURL(url); }, 1000); }
        }
    });
    render();
}());
