// A Samsung display as a HomeKit television: power, input sources, and a
// television speaker with volume and mute. The display is polled for its
// status; get handlers answer from the last status, so the Home app never waits
// on the display.

const { MDC, MDCTimeoutError, INPUT_SOURCES, KEYS } = require('./MDC.js');
const { storedFile, readStored, writeStored, learn } = require('./StoredSettings.js');

const DEFAULT_INPUTS = [
    { name: 'HDMI 1', source: 'HDMI1' },
    { name: 'HDMI 2', source: 'HDMI2' }
];

// After a change made from HomeKit, a poll that still reports the old value is
// ignored for this long, as the display may take a while to apply it.
const HOLD_MS = { input: 10000, volume: 5000, mute: 5000 };

// Power set from HomeKit is shown until the display reports it, or until this
// long has passed. While turning on or off, a display can report the old state
// or not answer at all (it restarts its network connection), for some seconds.
const POWER_CONFIRM_MS = { on: 60000, off: 30000 };
// How often the display is polled while it is turning on or off
const POWER_POLL_MS = 2000;
// A display that does not answer is shown as before, and polled every
// POWER_POLL_MS, until it has not answered for this long (noResponseAfter);
// then HomeKit shows No Response. A display on Wi-Fi was seen not answering for
// a few seconds up to about 25, several times a day. With Network Standby on, a
// display that is off still answers, so not answering is not a sign of off.
const NO_RESPONSE_AFTER_S = 30;
// After power on, nothing is sent to the display for this long, and the
// connection is opened anew, as python-samsung-mdc's example does (power on,
// close, wait 15 seconds). The display restarts its network connection while
// it turns on: it answered again 11 to 13 seconds after power on in tests.
const POWER_ON_SETTLE_MS = 15000;

// The display replies to an input change once it has switched: 4.0 to 4.8
// seconds in tests. The reply is waited for this long.
const INPUT_REPLY_TIMEOUT_MS = 10000;
// A chosen input is shown until the display replies or reports it, or until
// this long after it was sent has passed.
const INPUT_CONFIRM_MS = 20000;

// Retries for selecting an input while the display is still turning on
const INPUT_RETRIES = 8;
const INPUT_RETRY_DELAY_MS = 2500;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

class SamsungTelevision {
    constructor(platform, accessory, config) {
        this.platform = platform;
        this.accessory = accessory;
        this.config = config;
        this.log = platform.log;
        this.Service = platform.api.hap.Service;
        this.Characteristic = platform.api.hap.Characteristic;
        this.label = config.name;

        this.mdc = new MDC({
            host: config.host,
            port: config.port || 1515,
            displayId: config.displayId ?? 0,
            pin: config.pin,
            timeout: (config.timeout || 5) * 1000,
            log: this.log
        });
        this.pollInterval = Math.max(2, config.pollInterval || 10) * 1000;
        const noResponseAfter = Number(config.noResponseAfter ?? NO_RESPONSE_AFTER_S);
        this.noResponseAfter = (Number.isFinite(noResponseAfter) ? Math.min(300, Math.max(0, noResponseAfter)) : NO_RESPONSE_AFTER_S) * 1000;

        // What the display last reported; known once it has answered once
        this.state = { known: false, reachable: undefined, power: false, volume: null, mute: null, input: null };
        this.silentSince = undefined; // when the display stopped answering
        this.noResponse = false; // shown in HomeKit as No Response
        this.hold = {};
        this.powerTarget = undefined; // { on, since, until } while turning on or off from HomeKit
        this.inputTarget = undefined; // { source, name, since, until } for an input not replied to in time
        this.inputSelection = 0; // to abandon an older input retry loop
        this.playing = false; // for Play/Pause, as MDC has separate keys

        this.storageFile = storedFile(platform.api.user.storagePath(), config);
        this.stored = readStored(this.storageFile);

        this.inputs = this.configuredInputs();
        this.setUpServices();
        this.poll();
    }

    // --- Services ---

    setUpServices() {
        const C = this.Characteristic;

        this.accessory.getService(this.Service.AccessoryInformation)
            .setCharacteristic(C.Manufacturer, 'Samsung')
            .setCharacteristic(C.Model, this.config.model || this.stored.model || 'Display')
            .setCharacteristic(C.SerialNumber, this.stored.serial || `${this.config.host}#${this.config.displayId ?? 0}`);

        this.tv = this.accessory.addService(this.Service.Television, this.config.name);
        this.tv.setCharacteristic(C.ConfiguredName, this.stored.name || this.config.name);
        this.tv.getCharacteristic(C.ConfiguredName)
            .onSet(value => this.store(stored => { stored.name = value; }));
        this.tv.setCharacteristic(C.SleepDiscoveryMode, C.SleepDiscoveryMode.ALWAYS_DISCOVERABLE);

        this.tv.getCharacteristic(C.Active)
            .onGet(() => this.responding(() => this.state.power ? C.Active.ACTIVE : C.Active.INACTIVE))
            .onSet(value => this.setPower(value === C.Active.ACTIVE));

        this.tv.getCharacteristic(C.ActiveIdentifier)
            .onGet(() => this.responding(() => this.activeIdentifier()))
            .onSet(value => this.selectInput(value));

        this.tv.getCharacteristic(C.RemoteKey)
            .onSet(value => this.remoteKey(value));

        // "View TV Settings" in the Home app opens the display's menu
        this.tv.getCharacteristic(C.PowerModeSelection)
            .onSet(() => this.sendKey(KEYS.MENU, 'Menu'));

        this.speaker = this.accessory.addService(this.Service.TelevisionSpeaker, `${this.config.name} Speaker`);
        this.speaker
            .setCharacteristic(C.Active, C.Active.ACTIVE)
            .setCharacteristic(C.VolumeControlType, C.VolumeControlType.ABSOLUTE);
        this.speaker.getCharacteristic(C.Mute)
            .onGet(() => this.responding(() => Boolean(this.state.mute)))
            .onSet(value => this.setMute(value));
        this.speaker.getCharacteristic(C.Volume)
            .onGet(() => this.responding(() => this.state.volume ?? 0))
            .onSet(value => this.setVolume(value));
        // The volume buttons of the Remote in Control Center
        this.speaker.getCharacteristic(C.VolumeSelector)
            .onSet(value => this.volumeStep(value === C.VolumeSelector.INCREMENT));
        this.tv.addLinkedService(this.speaker);

        for (const input of this.inputs) {
            const stored = this.stored.inputs[input.source] || {};
            const visibility = stored.hidden ? C.CurrentVisibilityState.HIDDEN : C.CurrentVisibilityState.SHOWN;
            const service = this.accessory.addService(this.Service.InputSource, input.name, `input-${input.source}`);
            service
                .setCharacteristic(C.Identifier, input.source)
                .setCharacteristic(C.ConfiguredName, stored.name || input.name)
                .setCharacteristic(C.IsConfigured, C.IsConfigured.CONFIGURED)
                .setCharacteristic(C.InputSourceType, input.type)
                .setCharacteristic(C.CurrentVisibilityState, visibility)
                .setCharacteristic(C.TargetVisibilityState, visibility);
            service.getCharacteristic(C.ConfiguredName)
                .onSet(value => this.storeInput(input.source, { name: value }));
            service.getCharacteristic(C.TargetVisibilityState)
                .onSet(value => {
                    const hidden = value === C.TargetVisibilityState.HIDDEN;
                    service.updateCharacteristic(C.CurrentVisibilityState,
                        hidden ? C.CurrentVisibilityState.HIDDEN : C.CurrentVisibilityState.SHOWN);
                    this.storeInput(input.source, { hidden });
                });
            this.tv.addLinkedService(service);
        }
        // Without this, the Home app lists the inputs in no particular order
        this.tv.setCharacteristic(C.DisplayOrder,
            this.platform.api.hap.encode(1, this.inputs.map(input => input.source)).toString('base64'));
    }

    // The inputs from the configuration, by MDC source code; the defaults if
    // there are none. A source given more than once is used once.
    configuredInputs() {
        const configured = Array.isArray(this.config.inputs) && this.config.inputs.length
            ? this.config.inputs : DEFAULT_INPUTS;
        const inputs = [];
        for (const { name, source } of configured) {
            const code = typeof source === 'number' ? source : INPUT_SOURCES[String(source).toUpperCase()];
            if (code === undefined) {
                this.log.warn(`${this.label}: unknown input source "${source}", left out`);
                continue;
            }
            if (inputs.some(input => input.source === code)) {
                this.log.warn(`${this.label}: input source "${source}" is configured more than once, used once`);
                continue;
            }
            inputs.push({ name: name || String(source), source: code, type: this.inputSourceType(code) });
        }
        return inputs;
    }

    inputSourceType(code) {
        const T = this.Characteristic.InputSourceType;
        const name = Object.keys(INPUT_SOURCES).find(key => INPUT_SOURCES[key] === code) || '';
        if (name.startsWith('HDMI') || name === 'HD_BASE_T') return T.HDMI;
        if (name === 'DVI') return T.DVI;
        if (name === 'COMPONENT') return T.COMPONENT_VIDEO;
        if (name === 'S_VIDEO') return T.S_VIDEO;
        if (name.startsWith('AV') || name === 'SCART1' || name === 'BNC') return T.COMPOSITE_VIDEO;
        if (name === 'TV_DTV') return T.TUNER;
        if (name === 'INTERNAL_USB') return T.USB;
        if (name.includes('MAGIC_INFO') || ['URL_LAUNCHER', 'WEB_BROWSER', 'REMOTE_WORKSPACE', 'IWB'].includes(name)) {
            return T.APPLICATION;
        }
        return T.OTHER;
    }

    // The current input, or the first input if the display reports none yet
    activeIdentifier() {
        return this.state.input ?? this.inputs[0]?.source ?? 0;
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.pollTimer);
        this.mdc.close();
    }

    // --- Polling ---

    async poll() {
        clearTimeout(this.pollTimer);
        let next = this.pollInterval;
        try {
            const status = await this.mdc.getStatus();
            if (!this.answered() && this.state.reachable !== true) {
                this.log.info(`${this.label}: connected to ${this.config.host}`);
            }
            this.state.reachable = true;
            this.state.known = true;
            this.apply(status);
            if (!this.informationRead) this.readInformation();
        } catch (error) {
            const now = Date.now();
            this.silentSince ??= now;
            if (this.powerPending()) {
                // Expected while the display turns on or off: keep showing the
                // power set from HomeKit
                this.log.debug(`${this.label}: no status while turning ${this.powerTarget.on ? 'on' : 'off'} (${error.message})`);
            } else if (now - this.silentSince < this.noResponseAfter) {
                // Keep showing the last state: most gaps are short
                this.log.debug(`${this.label}: no status (${error.message}), trying again`);
                next = POWER_POLL_MS;
            } else {
                this.powerTimedOut();
                this.state.reachable = false;
                if (!this.noResponse) {
                    this.noResponse = true;
                    const seconds = Math.round((now - this.silentSince) / 1000);
                    this.log.warn(`${this.label}: no answer from ${this.config.host}${seconds ? ` for ${seconds} seconds` : ''} ` +
                        `(${error.message}); HomeKit shows No Response`);
                    this.showNoResponse();
                }
            }
        }
        if (!this.stopped) {
            const waiting = this.powerTarget || this.inputTarget;
            this.pollTimer = setTimeout(() => this.poll(), this.afterSettling(waiting ? POWER_POLL_MS : next));
        }
    }

    // Show this power state until the display reports it
    setPowerTarget(on) {
        const now = Date.now();
        this.powerTarget = {
            on,
            since: now,
            until: now + POWER_CONFIRM_MS[on ? 'on' : 'off'],
            settleUntil: on ? now + POWER_ON_SETTLE_MS : now
        };
        this.state.power = on;
    }

    // Whether power set from HomeKit is still waiting for the display to report it
    powerPending() {
        return Boolean(this.powerTarget) && Date.now() < this.powerTarget.until;
    }

    // Give up waiting for the display to report the power set from HomeKit
    powerTimedOut() {
        if (!this.powerTarget) return;
        const { on } = this.powerTarget;
        this.powerTarget = undefined;
        this.log.warn(`${this.label}: the display did not report ${on ? 'on' : 'off'} within ` +
            `${POWER_CONFIRM_MS[on ? 'on' : 'off'] / 1000} seconds; showing what it reports`);
    }

    // Power from a status: the power set from HomeKit is kept until the display
    // reports it, or until that has taken too long
    applyPower(power) {
        const target = this.powerTarget;
        if (target && power === target.on) {
            this.powerTarget = undefined;
            this.log.debug(`${this.label}: ${power ? 'on' : 'off'} confirmed after ${((Date.now() - target.since) / 1000).toFixed(1)} seconds`);
        } else if (target && this.powerPending()) {
            return;
        } else if (target) {
            this.powerTimedOut();
        }
        this.state.power = power;
    }

    // Poll again soon, to show a change the display makes after a command
    pollSoon(ms = 2000) {
        if (this.stopped) return;
        clearTimeout(this.pollTimer);
        this.pollTimer = setTimeout(() => this.poll(), this.afterSettling(ms));
    }

    // Milliseconds until the display has settled after power on (0 if it has)
    settlingFor() {
        const target = this.powerTarget;
        return target ? Math.max(0, target.settleUntil - Date.now()) : 0;
    }

    // A delay, extended to the end of settling after power on
    afterSettling(ms) {
        return Math.max(ms, this.settlingFor());
    }

    // Refuse a command while the display is settling after power on: it would
    // not be answered, and HomeKit would wait for it
    refuseWhileSettling(description) {
        const ms = this.settlingFor();
        if (!ms) return;
        this.log.info(`${this.label}: ${description} not sent: the display is turning on (ready in ${Math.ceil(ms / 1000)} seconds)`);
        const { HapStatusError, HAPStatus } = this.platform.api.hap;
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    apply(status) {
        const now = Date.now();
        this.applyPower(status.power);
        if (!this.applyInputTarget(status.input)) delete status.input;
        for (const key of ['volume', 'mute', 'input']) {
            if (status[key] === null || status[key] === undefined) continue;
            // A display that is off reports itself muted: keep the mute it had
            if (key === 'mute' && !status.power) continue;
            // While a HomeKit change is being applied, keep showing it
            if (this.hold[key] > now && status[key] !== this.state[key]) continue;
            delete this.hold[key];
            if (key === 'input' && status.input !== this.state.input && status.input !== 0 &&
                !this.inputs.some(input => input.source === status.input)) {
                this.log.info(`${this.label}: the display is on input 0x${status.input.toString(16)}, which is not configured`);
            }
            this.state[key] = status[key];
        }
        this.update();
    }

    // Whether a status's input is to be shown: not while an input that was not
    // replied to in time is still expected
    applyInputTarget(input) {
        const target = this.inputTarget;
        if (!target) return true;
        if (input === target.source) {
            this.inputTarget = undefined;
            this.log.debug(`${this.label}: input ${target.name} confirmed after ${((Date.now() - target.since) / 1000).toFixed(1)} seconds`);
            return true;
        }
        if (Date.now() < target.until) return false;
        this.inputTarget = undefined;
        delete this.hold.input;
        this.log.error(`${this.label}: the display did not switch to input ${target.name} within ${INPUT_CONFIRM_MS / 1000} seconds`);
        return true;
    }

    // The display answered (a status or a command): end a gap, and log it
    // unless it was expected while turning on or off. Returns whether a gap ended.
    answered() {
        if (this.silentSince === undefined) return false;
        const seconds = Math.round((Date.now() - this.silentSince) / 1000);
        if (this.noResponse) {
            this.log.info(`${this.label}: answering again, after ${seconds} seconds without an answer`);
        } else if (!this.powerTarget) {
            this.log.info(`${this.label}: did not answer for ${seconds} seconds`);
        }
        this.silentSince = undefined;
        this.noResponse = false;
        this.state.reachable = true;
        return true;
    }

    // A value for HomeKit, or No Response while the display does not answer
    responding(value) {
        if (!this.noResponse) return value();
        const { HapStatusError, HAPStatus } = this.platform.api.hap;
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    showNoResponse() {
        const C = this.Characteristic;
        const { HapStatusError, HAPStatus } = this.platform.api.hap;
        const error = new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        this.tv.updateCharacteristic(C.Active, error);
        this.tv.updateCharacteristic(C.ActiveIdentifier, error);
        this.speaker.updateCharacteristic(C.Volume, error);
        this.speaker.updateCharacteristic(C.Mute, error);
    }

    update() {
        const C = this.Characteristic;
        this.tv.updateCharacteristic(C.Active, this.state.power ? C.Active.ACTIVE : C.Active.INACTIVE);
        if (this.state.input) this.tv.updateCharacteristic(C.ActiveIdentifier, this.state.input);
        if (this.state.volume !== null) this.speaker.updateCharacteristic(C.Volume, this.state.volume);
        if (this.state.mute !== null) this.speaker.updateCharacteristic(C.Mute, this.state.mute);
    }

    // Model and serial number, once the display has answered
    async readInformation() {
        if (this.informationRead) return;
        const C = this.Characteristic;
        const info = this.accessory.getService(this.Service.AccessoryInformation);
        try {
            const model = await this.mdc.getModelName();
            const serial = await this.mdc.getSerialNumber();
            const software = await this.mdc.getSoftwareVersion().catch(() => '');
            if (learn(this.stored, { model, serial })) this.store();
            if (model && !this.config.model) info.updateCharacteristic(C.Model, model);
            if (serial) info.updateCharacteristic(C.SerialNumber, serial);
            this.informationRead = true;
            this.log.info(`${this.label}: ${model || 'model unknown'}, serial ${serial || 'unknown'}` +
                (software ? `, software ${software}` : ''));
        } catch (error) {
            this.log.debug(`${this.label}: could not read model and serial number: ${error.message}`);
        }
    }

    // --- Commands from HomeKit ---

    // Run a command; a failure is logged and shown in HomeKit as no response
    async command(description, action) {
        try {
            const result = await action();
            if (this.answered()) this.update();
            return result;
        } catch (error) {
            this.log.error(`${this.label}: ${description} failed: ${error.message}`);
            const { HapStatusError, HAPStatus } = this.platform.api.hap;
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
    }

    held(key, value) {
        this.state[key] = value;
        this.hold[key] = Date.now() + HOLD_MS[key];
    }

    async setPower(on) {
        this.log.info(`${this.label}: turning ${on ? 'on' : 'off'}`);
        if (on) {
            await this.command('turning on', () => this.powerOn());
        } else {
            await this.powerOff();
        }
        this.pollSoon(POWER_POLL_MS);
    }

    async powerOff() {
        this.inputSelection++; // abandon selecting an input
        this.inputTarget = undefined;
        if (this.poweringOn) await this.poweringOn.catch(() => undefined);
        if (this.offLater) return;
        if (this.powerPending() && this.powerTarget.on) {
            this.powerOffLater();
            return;
        }
        await this.command('turning off', () => this.mdc.setPower(false));
        this.setPowerTarget(false);
    }

    // Turned off while it is turning on, when it does not answer: show it as off,
    // and turn it off in the background once it does
    async powerOffLater() {
        const turningOn = this.powerTarget;
        const later = { turningOn, sending: false };
        const until = turningOn.settleUntil + POWER_CONFIRM_MS.on;
        this.offLater = later;
        this.powerTarget = { on: false, since: Date.now(), until: until + POWER_CONFIRM_MS.off, settleUntil: turningOn.settleUntil };
        this.state.power = false;
        this.update();
        this.log.info(`${this.label}: the display is turning on; it is turned off once it answers`);
        await delay(this.settlingFor());
        while (this.offLater === later && !this.stopped) {
            try {
                later.sending = true;
                await this.mdc.setPower(false);
                if (this.offLater !== later) return; // turned on again meanwhile
                this.offLater = undefined;
                this.setPowerTarget(false);
                this.pollSoon(POWER_POLL_MS);
                return;
            } catch (error) {
                later.sending = false;
                if (this.offLater !== later) return;
                if (Date.now() >= until) {
                    this.log.error(`${this.label}: turning off failed: ${error.message}`);
                    this.offLater = undefined;
                    this.powerTarget = undefined;
                    this.pollSoon(0);
                    return;
                }
                this.log.debug(`${this.label}: not turned off yet (${error.message}), retrying`);
            }
            await delay(POWER_POLL_MS);
        }
    }

    // Turn on, once: HomeKit may set Active and ActiveIdentifier together
    powerOn() {
        const later = this.offLater;
        this.offLater = undefined;
        if (later && !later.sending) {
            // Not turned off yet, so it is still turning on
            this.powerTarget = later.turningOn;
            this.state.power = true;
            this.update();
            return Promise.resolve();
        }
        if (!this.poweringOn) {
            this.poweringOn = this.mdc.setPower(true)
                .then(() => {
                    this.setPowerTarget(true);
                    this.mdc.close(); // reconnect after settling
                })
                .finally(() => { this.poweringOn = undefined; });
        }
        return this.poweringOn;
    }

    async selectInput(source) {
        const input = this.inputs.find(input => input.source === source);
        const name = input ? input.name : `0x${source.toString(16)}`;
        const selection = ++this.inputSelection;
        this.inputTarget = undefined;

        const turningOn = Boolean(this.poweringOn) || (this.powerPending() && this.powerTarget.on);
        if (this.state.power && !turningOn) {
            // HomeKit is answered at once, as the display takes seconds to
            // switch; the reply or a poll confirms the input
            this.log.info(`${this.label}: selecting input ${name}`);
            this.expectInput(source, name);
            this.sendInput(source, name, selection);
            return;
        }

        // Selecting an input of a display that is off turns it on first. While
        // it is starting it may refuse the input or not answer, so this is
        // retried in the background, and HomeKit shows the input meanwhile.
        if (turningOn) {
            this.log.info(`${this.label}: selecting input ${name} once the display has turned on`);
            if (this.poweringOn) await this.command('turning on', () => this.poweringOn);
        } else {
            this.log.info(`${this.label}: turning on to select input ${name}`);
            await this.command('turning on', () => this.powerOn());
        }
        this.held('input', source);
        this.update();
        (async () => {
            await delay(this.settlingFor());
            for (let attempt = 1; attempt <= INPUT_RETRIES; attempt++) {
                if (selection !== this.inputSelection) return;
                this.expectInput(source, name); // keep showing it while retrying
                if (await this.sendInput(source, name, selection, { retrying: attempt < INPUT_RETRIES })) return;
                await delay(INPUT_RETRY_DELAY_MS);
            }
        })();
    }

    // Show this input until the display replies or reports it
    expectInput(source, name) {
        const now = Date.now();
        this.held('input', source);
        this.inputTarget = { source, name, since: now, until: now + INPUT_CONFIRM_MS };
    }

    // Send an input change in the background. The display replies once it has
    // switched. Returns false if the display refused it or could not be
    // reached while retrying, to try again.
    async sendInput(source, name, selection, { retrying = false } = {}) {
        try {
            await this.mdc.setInput(source, Math.max(INPUT_REPLY_TIMEOUT_MS, this.mdc.timeout));
            if (selection !== this.inputSelection) return true;
            const target = this.inputTarget;
            if (target && target.source === source) {
                this.log.debug(`${this.label}: input ${name} switched after ${((Date.now() - target.since) / 1000).toFixed(1)} seconds`);
                this.inputTarget = undefined;
            }
            this.held('input', source);
            this.answered();
            this.update();
            return true;
        } catch (error) {
            if (selection !== this.inputSelection) return true;
            if (error instanceof MDCTimeoutError) {
                // Sent, but not replied to: check by polling
                this.log.info(`${this.label}: no reply to selecting input ${name}; checking that the display switches`);
                this.pollSoon(0);
                return true;
            }
            if (retrying) {
                this.log.debug(`${this.label}: input ${name} not selected yet (${error.message}), retrying`);
                return false;
            }
            this.log.error(`${this.label}: selecting input ${name} failed: ${error.message}`);
            this.inputTarget = undefined;
            delete this.hold.input;
            this.pollSoon(0);
            return true;
        }
    }

    async setVolume(volume) {
        this.refuseWhileSettling('volume');
        this.log.info(`${this.label}: volume ${volume}`);
        await this.command('setting the volume', () => this.mdc.setVolume(volume));
        this.held('volume', volume);
    }

    async setMute(mute) {
        this.refuseWhileSettling(mute ? 'mute' : 'unmute');
        this.log.info(`${this.label}: ${mute ? 'muting' : 'unmuting'}`);
        await this.command(mute ? 'muting' : 'unmuting', () => this.mdc.setMute(mute));
        this.held('mute', mute);
    }

    async volumeStep(up) {
        this.refuseWhileSettling(`volume ${up ? 'up' : 'down'}`);
        this.log.debug(`${this.label}: volume ${up ? 'up' : 'down'}`);
        await this.command(`volume ${up ? 'up' : 'down'}`, () => this.mdc.volumeStep(up));
        // The display sets the new volume: show it at the next poll
        delete this.hold.volume;
        this.pollSoon(1000);
    }

    // Keys of the Remote in Control Center, sent as virtual remote keys
    async remoteKey(value) {
        const K = this.Characteristic.RemoteKey;
        const keys = {
            [K.ARROW_UP]: [KEYS.UP, 'Up'],
            [K.ARROW_DOWN]: [KEYS.DOWN, 'Down'],
            [K.ARROW_LEFT]: [KEYS.LEFT, 'Left'],
            [K.ARROW_RIGHT]: [KEYS.RIGHT, 'Right'],
            [K.SELECT]: [KEYS.ENTER, 'Enter'],
            [K.BACK]: [KEYS.RETURN, 'Return'],
            [K.EXIT]: [KEYS.EXIT, 'Exit'],
            [K.INFORMATION]: [KEYS.INFO, 'Info'],
            [K.REWIND]: [KEYS.REWIND, 'Rewind'],
            [K.FAST_FORWARD]: [KEYS.FAST_FORWARD, 'Fast forward']
        };
        if (value === K.PLAY_PAUSE) {
            // MDC has separate Play and Pause keys: alternate between them
            this.playing = !this.playing;
            await this.sendKey(this.playing ? KEYS.PLAY : KEYS.PAUSE, this.playing ? 'Play' : 'Pause');
            return;
        }
        const key = keys[value];
        if (!key) {
            this.log.debug(`${this.label}: remote key ${value} has no MDC equivalent`);
            return;
        }
        await this.sendKey(...key);
    }

    async sendKey(key, name) {
        this.refuseWhileSettling(`remote key ${name}`);
        this.log.debug(`${this.label}: remote key ${name}`);
        await this.command(`remote key ${name}`, () => this.mdc.remoteKey(key));
    }

    // --- Names and visibility set in HomeKit, model and serial number, kept
    // across restarts ---

    store(change) {
        change?.(this.stored);
        try {
            writeStored(this.storageFile, this.stored);
        } catch (error) {
            this.log.warn(`${this.label}: could not save its settings: ${error.message}`);
        }
    }

    storeInput(source, change) {
        this.store(stored => {
            stored.inputs[source] = { ...stored.inputs[source], ...change };
        });
    }
}

module.exports = { SamsungTelevision };
