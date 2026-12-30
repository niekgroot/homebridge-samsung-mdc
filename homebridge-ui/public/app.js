// Custom settings page. Changes are passed to the Homebridge settings window with
// updatePluginConfig(); its Save button writes them to the config. Testing a
// display only reads from it, and fills in its model (see ../server.js).
const PLATFORM_NAME = 'SamsungMDC';
const DEFAULT_NAME = 'Samsung MDC'; // shown as the log prefix
const DEFAULTS = { port: 1515, displayId: 0, pollInterval: 10, timeout: 5, noResponseAfter: 30 };
// MDC cannot list a display's inputs, so every display starts with these
const DEFAULT_INPUTS = [{ name: 'HDMI 1', source: 'HDMI1' }, { name: 'HDMI 2', source: 'HDMI2' }];

const container = document.getElementById('displays');
const pageStatus = document.getElementById('page-status');
const addDisplayButton = document.getElementById('add-display');

let configs = null;  // all platform configs of this plugin, as loaded
let sources = [];    // [{ source, label }] in the order to offer them
let displays = [];   // displays being edited, see fromConfig
let nextKey = 0;     // keeps each display's test result with it when others are removed

function element(tag, properties = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(properties)) {
        if (key.includes('-')) node.setAttribute(key, value);
        else node[key] = value;
    }
    for (const child of children) if (child) node.append(child);
    return node;
}

function sourceLabel(source) {
    return sources.find(entry => entry.source === source)?.label ?? source;
}

function setPageStatus(message, kind = '') {
    pageStatus.textContent = message;
    pageStatus.className = `mb-2 ${kind === 'error' ? 'text-danger' : 'note'}`;
}

// --- Config <-> editing state ---

function fromConfig(config = {}) {
    const text = value => (value === undefined || value === null ? '' : String(value));
    return {
        key: nextKey++,
        name: text(config.name),
        host: text(config.host),
        port: text(config.port ?? DEFAULTS.port),
        displayId: text(config.displayId ?? DEFAULTS.displayId),
        pin: text(config.pin),
        model: text(config.model),
        pollInterval: text(config.pollInterval ?? DEFAULTS.pollInterval),
        timeout: text(config.timeout ?? DEFAULTS.timeout),
        noResponseAfter: text(config.noResponseAfter ?? DEFAULTS.noResponseAfter),
        inputs: (Array.isArray(config.inputs) ? config.inputs : []).map(input => ({
            name: text(input?.name),
            source: text(input?.source).toUpperCase()
        })),
        test: null // { state: 'testing' | 'ok' | 'error', result | message }
    };
}

function toInteger(value, fallback) {
    const number = Number(String(value).trim());
    return String(value).trim() !== '' && Number.isInteger(number) ? number : fallback;
}

// The config of a display; defaults are left out. Null if it cannot be saved.
function toConfig(display) {
    const name = display.name.trim();
    const host = display.host.trim();
    if (!name || !host) return null;

    const config = { name, host };
    const port = toInteger(display.port, DEFAULTS.port);
    if (port !== DEFAULTS.port) config.port = port;
    config.displayId = toInteger(display.displayId, DEFAULTS.displayId);
    if (display.pin.trim()) config.pin = display.pin.trim();
    if (display.model.trim()) config.model = display.model.trim();
    const pollInterval = toInteger(display.pollInterval, DEFAULTS.pollInterval);
    if (pollInterval !== DEFAULTS.pollInterval) config.pollInterval = pollInterval;
    const timeout = toInteger(display.timeout, DEFAULTS.timeout);
    if (timeout !== DEFAULTS.timeout) config.timeout = timeout;
    const noResponseAfter = toInteger(display.noResponseAfter, DEFAULTS.noResponseAfter);
    if (noResponseAfter !== DEFAULTS.noResponseAfter) config.noResponseAfter = noResponseAfter;

    const inputs = display.inputs
        .filter(input => input.source)
        .map(input => ({ name: input.name.trim() || sourceLabel(input.source), source: input.source }));
    if (inputs.length) config.inputs = inputs;
    return config;
}

function identity(display) {
    return `${display.host.trim().toLowerCase()}:${toInteger(display.port, DEFAULTS.port)}#${toInteger(display.displayId, DEFAULTS.displayId)}`;
}

// What is wrong with a display, as shown below it
function problems(display) {
    const list = [];
    if (!display.name.trim() || !display.host.trim()) {
        list.push('Enter a name and an IP address or hostname; until then this display is not saved.');
    }
    const port = Number(display.port);
    if (display.port.trim() && !(Number.isInteger(port) && port >= 1 && port <= 65535)) list.push('The port must be 1 to 65535.');
    const id = Number(display.displayId);
    if (display.displayId.trim() && !(Number.isInteger(id) && id >= 0 && id <= 254)) list.push('The display ID must be 0 to 254.');
    if (display.pin.trim() && !/^\d{1,4}$/.test(display.pin.trim())) list.push('The PIN must be up to 4 digits.');
    const poll = Number(display.pollInterval);
    if (display.pollInterval.trim() && !(poll >= 2 && poll <= 300)) list.push('The poll interval must be 2 to 300 seconds.');
    const timeout = Number(display.timeout);
    if (display.timeout.trim() && !(timeout >= 1 && timeout <= 30)) list.push('The timeout must be 1 to 30 seconds.');
    const noResponseAfter = Number(display.noResponseAfter);
    if (display.noResponseAfter.trim() && !(Number.isInteger(noResponseAfter) && noResponseAfter >= 0 && noResponseAfter <= 300)) {
        list.push('No Response after must be 0 to 300 seconds.');
    }

    const seen = new Set();
    for (const input of display.inputs) {
        if (!input.source) continue;
        if (seen.has(input.source)) list.push(`${sourceLabel(input.source)} is chosen more than once: it is shown once.`);
        seen.add(input.source);
    }
    if (display.host.trim() && displays.some(other => other !== display && identity(other) === identity(display))) {
        list.push('Another display has the same address, port and display ID: only the first is used.');
    }
    return list;
}

async function updateConfig() {
    if (!configs) return;
    let config = configs.find(entry => entry.platform === PLATFORM_NAME);
    if (!config) {
        config = { platform: PLATFORM_NAME, name: DEFAULT_NAME };
        configs.push(config);
    }
    if (!config.name) config.name = DEFAULT_NAME;
    config.displays = displays.map(toConfig).filter(Boolean);

    try {
        await homebridge.updatePluginConfig(configs);
    } catch (error) {
        setPageStatus(`Could not update the configuration: ${error.message}`, 'error');
    }
}

// After a change to a field: pass it on and refresh the display's notes,
// without re-rendering (which would move the focus).
function edited(display) {
    renderProblems(display);
    updateConfig();
}

// After a change to the list of displays or inputs
function changed() {
    render();
    updateConfig();
}

// --- Rendering ---

const problemNodes = new Map(); // display key -> its notes element
const testNodes = new Map();    // display key -> { button, status, inputs } to update after a test

function renderProblems(display) {
    const node = problemNodes.get(display.key);
    if (!node) return;
    node.replaceChildren(...problems(display).map(text =>
        element('div', { className: 'note text-warning', textContent: text })));
}

function field(display, key, label, { type = 'text', placeholder = '', note = '', width = '' } = {}) {
    const id = `display-${display.key}-${key}`;
    const input = element('input', {
        className: 'form-control', id, type, value: display[key], placeholder, autocomplete: 'off'
    });
    input.addEventListener('input', () => {
        display[key] = input.value;
        edited(display);
    });
    return element('div', { className: `mb-2 ${width}` }, [
        element('label', { className: 'form-label', htmlFor: id, textContent: label }),
        input,
        note ? element('div', { className: 'note mt-1', textContent: note }) : null
    ]);
}

// Fill in the model, if it is known and the field is empty or is to be replaced
function fillIn(display, { model }, replace = false) {
    if (!model || (display.model.trim() && !replace)) return false;
    display.model = model;
    const input = document.getElementById(`display-${display.key}-model`);
    if (input) input.value = model;
    return true;
}

function testStatus(display) {
    const test = display.test;
    if (!test) return element('div', { className: 'note mt-1', textContent: 'Not tested yet.' });
    if (test.state === 'testing') return element('div', { className: 'note mt-1', textContent: 'Testing…' });
    if (test.state === 'error') return element('div', { className: 'text-danger mt-1', textContent: `Failed: ${test.message}` });

    const r = test.result;
    if (!r.power && !display.model.trim()) {
        return element('div', {
            className: 'text-warning mt-1',
            textContent: 'Connected, but off. Turn the display on and test again to fill in its model.'
        });
    }
    const parts = [r.power ? 'on' : 'off', `input ${r.inputLabel}`];
    if (r.volume !== null) parts.push(`volume ${r.volume}${r.mute ? ', muted' : ''}`);
    const about = [r.model, r.serial && `serial ${r.serial}`, r.software && `software ${r.software}`].filter(Boolean).join(', ');
    return element('div', { className: 'text-success mt-1', textContent: `OK: ${about || 'connected'}. Now ${parts.join(', ')}.` });
}

function renderInputs(display) {
    const box = element('div', { className: 'mb-2' }, [
        element('div', { className: 'form-label', textContent: 'Inputs' }),
        element('div', {
            className: 'note mb-2',
            textContent: 'Shown in this order. MDC cannot list a display\'s inputs: only add the ones it has.'
        })
    ]);

    display.inputs.forEach((input, index) => {
        const nameInput = element('input', {
            className: 'form-control name', type: 'text', value: input.name,
            placeholder: input.source ? sourceLabel(input.source) : 'Name', 'aria-label': 'Input name'
        });
        nameInput.addEventListener('input', () => {
            input.name = nameInput.value;
            edited(display);
        });

        const select = element('select', { className: 'form-select source', 'aria-label': 'Input source' });
        select.append(element('option', { value: '', textContent: 'Choose a source…' }));
        for (const entry of sources) {
            select.append(element('option', { value: entry.source, textContent: `${entry.label} (${entry.source})` }));
        }
        select.value = input.source;
        select.addEventListener('change', () => {
            // A name that was the old source's label follows the new source
            if (!input.name.trim() || input.name === sourceLabel(input.source)) input.name = sourceLabel(select.value);
            input.source = select.value;
            changed();
        });

        const button = (text, title, action, disabled = false) => {
            const node = element('button', {
                className: 'btn btn-sm btn-outline-secondary', type: 'button', textContent: text, title, disabled
            });
            node.setAttribute('aria-label', title);
            node.addEventListener('click', action);
            return node;
        };
        const move = offset => () => {
            const [moved] = display.inputs.splice(index, 1);
            display.inputs.splice(index + offset, 0, moved);
            changed();
        };

        box.append(element('div', { className: 'input-row' }, [
            nameInput,
            select,
            button('↑', 'Move up', move(-1), index === 0),
            button('↓', 'Move down', move(1), index === display.inputs.length - 1),
            button('✕', 'Remove input', () => {
                display.inputs.splice(index, 1);
                changed();
            })
        ]));
    });

    if (!display.inputs.length) {
        box.append(element('div', { className: 'note mb-2', textContent: 'No inputs: HDMI 1 and HDMI 2 are shown.' }));
    }

    const buttons = element('div', { className: 'd-flex flex-wrap gap-2' });
    const addButton = element('button', { className: 'btn btn-sm btn-outline-primary', type: 'button', textContent: 'Add input' });
    addButton.addEventListener('click', () => {
        display.inputs.push({ name: '', source: '' });
        changed();
    });
    buttons.append(addButton);

    // The input the display is on, if the test found one that is not listed
    const current = display.test?.state === 'ok' ? display.test.result : null;
    if (current?.inputSource && !display.inputs.some(input => input.source === current.inputSource)) {
        const addCurrent = element('button', {
            className: 'btn btn-sm btn-outline-success', type: 'button',
            textContent: `Add ${current.inputLabel} (the current input)`
        });
        addCurrent.addEventListener('click', () => {
            display.inputs.push({ name: current.inputLabel, source: current.inputSource });
            changed();
        });
        buttons.append(addCurrent);
    }
    box.append(buttons);
    return box;
}

function renderDisplay(display, index) {
    const body = element('div', { className: 'card-body' });

    body.append(field(display, 'name', 'Name', { placeholder: 'Meeting Room' }));

    // Address with its Test button
    const hostId = `display-${display.key}-host`;
    const hostInput = element('input', {
        className: 'form-control', id: hostId, type: 'text', value: display.host, autocomplete: 'off', placeholder: '172.16.3.40'
    });
    hostInput.addEventListener('input', () => {
        display.host = hostInput.value;
        edited(display);
    });
    const testButton = element('button', {
        className: 'btn btn-secondary', type: 'button', textContent: 'Test and configure', disabled: display.test?.state === 'testing'
    });
    testButton.addEventListener('click', () => testDisplay(display, true));
    const status = element('div', { role: 'status', 'aria-live': 'polite' }, [testStatus(display)]);
    body.append(element('div', { className: 'mb-2' }, [
        element('label', { className: 'form-label', htmlFor: hostId, textContent: 'IP address or hostname' }),
        element('div', { className: 'input-group' }, [hostInput, testButton]),
        element('div', {
            className: 'note mt-1',
            textContent: 'Test and configure replaces the model below with the display\'s own, and the inputs with HDMI 1 and HDMI 2. Nothing is kept until you save.'
        }),
        status
    ]));

    body.append(element('div', { className: 'row' }, [
        field(display, 'displayId', 'Display ID', { type: 'number', width: 'col-sm-6', note: 'As set on the display, often 0 or 1.' }),
        field(display, 'pin', 'Secured Protocol PIN', { width: 'col-sm-6', note: 'Only if the Secured Protocol is on.' })
    ]));

    const inputs = element('div', {}, [renderInputs(display)]);
    testNodes.set(display.key, { button: testButton, status, inputs });
    body.append(inputs);

    body.append(element('details', { className: 'mb-2' }, [
        element('summary', { textContent: 'Advanced' }),
        element('div', { className: 'row mt-2' }, [
            field(display, 'model', 'Model', { width: 'col-sm-4', note: 'Shown in HomeKit. Set by Test and configure.' }),
            field(display, 'port', 'Port', { type: 'number', width: 'col-sm-4', note: 'MDC, normally 1515.' }),
            field(display, 'pollInterval', 'Poll interval (seconds)', { type: 'number', width: 'col-sm-4' }),
            field(display, 'timeout', 'Response timeout (seconds)', { type: 'number', width: 'col-sm-4' }),
            field(display, 'noResponseAfter', 'No Response after not answering for (seconds)', {
                type: 'number', width: 'col-sm-4',
                note: 'Until then, HomeKit shows the display as it was. 0: at once.'
            })
        ])
    ]));

    const notes = element('div', { className: 'mb-2' });
    problemNodes.set(display.key, notes);
    body.append(notes);

    const removeButton = element('button', { className: 'btn btn-sm btn-outline-danger', type: 'button', textContent: 'Remove display' });
    removeButton.addEventListener('click', () => {
        displays.splice(index, 1);
        changed();
    });
    body.append(removeButton);

    return element('div', { className: 'card mb-3' }, [body]);
}

// Show a display's test state, without re-rendering the page (which would move
// the focus from a field being edited)
function renderTest(display) {
    const nodes = testNodes.get(display.key);
    if (!nodes) return;
    nodes.button.disabled = display.test?.state === 'testing';
    nodes.status.replaceChildren(testStatus(display));
    nodes.inputs.replaceChildren(renderInputs(display)); // offers the current input
}

function render() {
    problemNodes.clear();
    testNodes.clear();
    container.replaceChildren(...displays.map(renderDisplay));
    displays.forEach(renderProblems);
    if (!displays.length) {
        container.append(element('p', { className: 'note', textContent: 'No displays yet: add one.' }));
    }
}

// --- Testing (read-only) ---

// configure: replace the model, and set the default inputs, instead of only
// filling in an empty model
async function testDisplay(display, configure = false) {
    if (!display.host.trim()) {
        display.test = { state: 'error', message: 'enter an IP address or hostname first.' };
        renderTest(display);
        return;
    }
    display.test = { state: 'testing' };
    renderTest(display);
    try {
        const result = await homebridge.request('/test', {
            host: display.host.trim(),
            port: toInteger(display.port, DEFAULTS.port),
            displayId: toInteger(display.displayId, DEFAULTS.displayId),
            pin: display.pin.trim()
        });
        display.test = { state: 'ok', result };
        if (configure) display.inputs = DEFAULT_INPUTS.map(input => ({ ...input }));
        if (fillIn(display, result, configure) || configure) edited(display);
    } catch (error) {
        display.test = { state: 'error', message: error.message };
    }
    renderTest(display);
}

// --- Start ---

async function load() {
    try {
        [configs, sources] = await Promise.all([homebridge.getPluginConfig(), homebridge.request('/sources')]);
        const config = configs.find(entry => entry.platform === PLATFORM_NAME);
        displays = (Array.isArray(config?.displays) ? config.displays : []).map(fromConfig);
        const filled = await Promise.all(displays.filter(display => display.host.trim()).map(async display =>
            fillIn(display, await homebridge.request('/known', {
                host: display.host.trim(),
                port: toInteger(display.port, DEFAULTS.port),
                displayId: toInteger(display.displayId, DEFAULTS.displayId)
            }).catch(() => ({})))));
        render();
        if (filled.includes(true)) updateConfig();
        return true;
    } catch (error) {
        setPageStatus(`Could not load the plugin configuration: ${error.message}`, 'error');
        addDisplayButton.disabled = true;
        return false;
    }
}

addDisplayButton.addEventListener('click', () => {
    const display = fromConfig({ inputs: DEFAULT_INPUTS });
    displays.push(display);
    changed();
    document.getElementById(`display-${display.key}-name`)?.focus();
});

// Test the configured displays straight away (read-only), one at a time. This
// keeps the model and inputs that are set.
load().then(async loaded => {
    if (!loaded) return;
    for (const display of [...displays]) {
        if (display.host.trim()) await testDisplay(display);
    }
});
