const { SamsungTelevision } = require('./televisionAccessory.js');

const PLUGIN_NAME = 'homebridge-samsung-mdc';
const PLATFORM_NAME = 'SamsungMDC';

module.exports = (api) => {
    api.registerPlatform(PLATFORM_NAME, SamsungMDCPlatform);
};

// Each configured display is published as an external accessory: HomeKit
// shows only one television per bridge, so a television is paired on its own,
// with the bridge's setup code. External accessories are not cached by
// Homebridge, so they are created anew at every start.
class SamsungMDCPlatform {
    constructor(log, config, api) {
        this.log = log;
        this.config = config || {};
        this.api = api;
        this.televisions = [];

        api.on('didFinishLaunching', () => this.publishDisplays());
        api.on('shutdown', () => this.televisions.forEach(television => television.stop()));
    }

    // Not used: external accessories are never restored from the cache
    configureAccessory() {}

    publishDisplays() {
        const displays = Array.isArray(this.config.displays) ? this.config.displays : [];
        if (!displays.length) {
            this.log.warn('No displays configured');
            return;
        }

        const seen = new Set();
        const accessories = [];
        for (const display of displays) {
            if (!display || !display.host) {
                this.log.warn('A display without a host is left out');
                continue;
            }
            const id = `${display.host}:${display.port || 1515}#${display.displayId ?? 0}`;
            if (seen.has(id)) {
                this.log.warn(`Display ${id} is configured more than once, used once`);
                continue;
            }
            seen.add(id);

            const config = { ...display, name: display.name || `Samsung ${display.host}` };
            const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${id}`);
            const accessory = new this.api.platformAccessory(config.name, uuid, this.api.hap.Categories.TELEVISION);
            this.televisions.push(new SamsungTelevision(this, accessory, config));
            accessories.push(accessory);
            this.log.info(`Publishing ${config.name} (${id}) as a television accessory`);
        }

        if (accessories.length) this.api.publishExternalAccessories(PLUGIN_NAME, accessories);
    }
}
