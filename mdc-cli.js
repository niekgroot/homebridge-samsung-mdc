#!/usr/bin/env node
// Checks the connection to a display with the plugin's own MDC client.
//
//   node mdc-cli.js [--pin 1234] [--debug] DISPLAY_ID@HOST[:PORT] COMMAND [VALUE]
//
// Commands: status, info, power on|off, volume 0-100, volume up|down,
// mute on|off, input SOURCE (e.g. HDMI1), key KEY (e.g. MENU)

const { MDC, INPUT_SOURCES, KEYS } = require('./MDC.js');

const args = process.argv.slice(2);
let pin;
let debug = false;
while (args[0] && args[0].startsWith('--')) {
    const option = args.shift();
    if (option === '--pin') pin = args.shift();
    else if (option === '--debug') debug = true;
    else fail(`Unknown option ${option}`);
}
const [target, command, value] = args;
const match = /^(\d+)@([^:]+)(?::(\d+))?$/.exec(target || '');
if (!match || !command) {
    fail('Usage: node mdc-cli.js [--pin 1234] [--debug] DISPLAY_ID@HOST[:PORT] COMMAND [VALUE]');
}

const log = { debug: message => { if (debug) console.error(message); } };
const mdc = new MDC({ host: match[2], port: Number(match[3] || 1515), displayId: Number(match[1]), pin, log });
const sourceName = code => Object.keys(INPUT_SOURCES).find(name => INPUT_SOURCES[name] === code) ?? `0x${code.toString(16)}`;
const onOff = () => {
    if (value !== 'on' && value !== 'off') fail(`${command} needs on or off`);
    return value === 'on';
};

const commands = {
    async status() {
        const status = await mdc.getStatus();
        return { ...status, input: sourceName(status.input) };
    },
    async info() {
        return {
            model: await mdc.getModelName(),
            serial: await mdc.getSerialNumber(),
            software: await mdc.getSoftwareVersion()
        };
    },
    power: () => mdc.setPower(onOff()),
    mute: () => mdc.setMute(onOff()),
    volume() {
        if (value === 'up' || value === 'down') return mdc.volumeStep(value === 'up');
        const volume = Number(value);
        if (!Number.isInteger(volume) || volume < 0 || volume > 100) fail('volume needs 0-100, up or down');
        return mdc.setVolume(volume);
    },
    input() {
        const source = INPUT_SOURCES[String(value).toUpperCase()];
        if (source === undefined) fail(`input needs one of ${Object.keys(INPUT_SOURCES).join(', ')}`);
        return mdc.setInput(source);
    },
    key() {
        const key = KEYS[String(value).toUpperCase()];
        if (key === undefined) fail(`key needs one of ${Object.keys(KEYS).join(', ')}`);
        return mdc.remoteKey(key);
    }
};

if (!commands[command]) fail(`Unknown command ${command}: use ${Object.keys(commands).join(', ')}`);
commands[command]()
    .then(result => console.log(result === undefined ? 'OK' : result))
    .catch(error => {
        console.error(`Error: ${error.message}`);
        process.exitCode = 1;
    })
    .finally(() => mdc.close());

function fail(message) {
    console.error(message);
    process.exit(2);
}
