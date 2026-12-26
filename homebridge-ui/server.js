// Server side of the custom settings page. Its test only reads from the
// display (status, model, serial number, software version): it never sends a
// command that changes the display, so testing cannot turn it on.
const net = require('node:net');
const { HomebridgePluginUiServer, RequestError } = require('@homebridge/plugin-ui-utils');
const { MDC, INPUT_SOURCES } = require('../MDC.js');
const schema = require('../config.schema.json');

const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/;

// Source names and labels, in the order of the configuration schema
const SOURCES = schema.schema.properties.displays.items.properties.inputs.items.properties.source.oneOf
    .map(option => ({ source: option.enum[0], label: option.title, code: INPUT_SOURCES[option.enum[0]] }));

class SamsungMDCUiServer extends HomebridgePluginUiServer {
    constructor() {
        super();
        this.onRequest('/sources', () => SOURCES);
        this.onRequest('/test', this.test.bind(this));
        this.ready();
    }

    async test(payload = {}) {
        const host = typeof payload.host === 'string' ? payload.host.trim() : '';
        if (!host || (net.isIP(host) === 0 && (!HOSTNAME_PATTERN.test(host) || /^[\d.]+$/.test(host)))) {
            throw new RequestError('Enter a valid IP address or hostname.', { status: 400 });
        }
        const port = Number(payload.port ?? 1515);
        const displayId = Number(payload.displayId ?? 0);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new RequestError('The port must be 1 to 65535.', { status: 400 });
        }
        if (!Number.isInteger(displayId) || displayId < 0 || displayId > 254) {
            throw new RequestError('The display ID must be 0 to 254.', { status: 400 });
        }
        const pin = typeof payload.pin === 'string' ? payload.pin.trim() : '';
        if (pin && !/^\d{1,4}$/.test(pin)) {
            throw new RequestError('The PIN must be up to 4 digits.', { status: 400 });
        }

        const mdc = new MDC({ host, port, displayId, pin: pin || undefined, timeout: 5000 });
        try {
            const status = await mdc.getStatus();
            // Model, serial and software are not essential: a display may not have them
            const optional = read => read().catch(() => '');
            const model = await optional(() => mdc.getModelName());
            const serial = await optional(() => mdc.getSerialNumber());
            const software = await optional(() => mdc.getSoftwareVersion());
            const source = SOURCES.find(entry => entry.code === status.input);
            return {
                ...status,
                inputSource: source ? source.source : null,
                inputLabel: source ? source.label : `0x${status.input.toString(16).toUpperCase()}`,
                model,
                serial,
                software
            };
        } catch (error) {
            const message = error.code === 'ECONNREFUSED'
                ? `Connection refused by ${host}:${port}: check that MDC is set to RJ45 (LAN) on the display.`
                : error.code === 'EHOSTUNREACH' || error.code === 'ENETUNREACH'
                    ? `${host} cannot be reached from the Homebridge server.`
                    : error.code === 'ENOTFOUND'
                        ? `${host} is not a known hostname.`
                        : error.message;
            throw new RequestError(message, { status: 502 });
        } finally {
            mdc.close();
        }
    }
}

new SamsungMDCUiServer();
