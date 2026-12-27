// What is kept per display, by address and display ID, in samsung-mdc/ in the
// Homebridge storage folder: names and visibility set in the Home app, and the
// model and serial number the display reported. Used by the plugin and by the
// Test button of the settings page.

const fs = require('fs');
const path = require('path');

function storedFile(storagePath, { host, port, displayId }) {
    return path.join(storagePath, 'samsung-mdc', `${host.replace(/[^A-Za-z0-9.-]/g, '_')}-${port || 1515}-${displayId ?? 0}.json`);
}

function readStored(file) {
    try {
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { ...stored, inputs: stored.inputs || {} };
    } catch {
        return { inputs: {} };
    }
}

function writeStored(file, stored) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(stored, null, 2));
}

// Take over the model and serial number a display reports; what it does not
// report does not erase what is known. Returns whether anything changed.
function learn(stored, { model, serial }) {
    const before = JSON.stringify(stored);
    if (model) stored.model = model;
    if (serial) stored.serial = serial;
    return JSON.stringify(stored) !== before;
}

module.exports = { storedFile, readStored, writeStored, learn };
