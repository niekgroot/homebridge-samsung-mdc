// Samsung MDC (Multiple Display Control) client over TCP, optionally over TLS
// ("Secured Protocol" with a PIN). Framing and command codes follow
// python-samsung-mdc (https://github.com/vgavro/samsung-mdc):
//
//   request:  0xAA cmd displayId length data... checksum
//   response: 0xAA 0xFF displayId length ('A'|'N') cmd data... checksum
//
// The checksum is the sum of all bytes after 0xAA, modulo 256. Commands are
// sent one at a time; the connection is closed when idle, so other MDC clients
// can reach the display between polls.

const net = require('net');
const tls = require('tls');

const HEADER = 0xAA;
const RESPONSE = 0xFF;
const ACK = 0x41; // 'A'
const NAK = 0x4E; // 'N'

const CMD = {
    STATUS: 0x00,
    SERIAL_NUMBER: 0x0B,
    SOFTWARE_VERSION: 0x0E,
    POWER: 0x11,
    VOLUME: 0x12,
    MUTE: 0x13,
    INPUT_SOURCE: 0x14,
    VOLUME_CHANGE: 0x62,
    MODEL_NAME: 0x8A,
    VIRTUAL_REMOTE: 0xB0
};

// Input sources (INPUT_SOURCE.INPUT_SOURCE_STATE), by the names
// python-samsung-mdc uses for them.
const INPUT_SOURCES = {
    S_VIDEO: 0x04,
    COMPONENT: 0x08,
    AV: 0x0C,
    AV2: 0x0D,
    SCART1: 0x0E,
    PC: 0x14,
    DVI: 0x18,
    BNC: 0x1E,
    MAGIC_INFO: 0x20,
    HDMI1: 0x21,
    HDMI2: 0x23,
    DISPLAY_PORT_1: 0x25,
    DISPLAY_PORT_2: 0x26,
    DISPLAY_PORT_3: 0x27,
    HDMI3: 0x31,
    HDMI4: 0x33,
    TV_DTV: 0x40,
    PLUG_IN_MODE: 0x50,
    HD_BASE_T: 0x55,
    OCM: 0x56,
    MEDIA_MAGIC_INFO_S: 0x60,
    WIDI_SCREEN_MIRRORING: 0x61,
    INTERNAL_USB: 0x62,
    URL_LAUNCHER: 0x63,
    IWB: 0x64,
    WEB_BROWSER: 0x65,
    REMOTE_WORKSPACE: 0x66
};

// Sources that are only reported, as a variant of a settable one: the PC
// variants of HDMI, and DVI video.
const INPUT_SOURCE_ALIASES = {
    0x1F: 0x18, // DVI_VIDEO -> DVI
    0x22: 0x21, // HDMI1_PC -> HDMI1
    0x24: 0x23, // HDMI2_PC -> HDMI2
    0x32: 0x31, // HDMI3_PC -> HDMI3
    0x34: 0x33  // HDMI4_PC -> HDMI4
};

// Virtual remote keys (VIRTUAL_REMOTE.KEY_CODE) used by the plugin
const KEYS = {
    MENU: 0x1A,
    INFO: 0x1F,
    EXIT: 0x2D,
    REWIND: 0x45,
    STOP: 0x46,
    PLAY: 0x47,
    FAST_FORWARD: 0x48,
    PAUSE: 0x4A,
    RETURN: 0x58,
    UP: 0x60,
    DOWN: 0x61,
    RIGHT: 0x62,
    LEFT: 0x65,
    ENTER: 0x68
};

const NAK_ERRORS = {
    0x00: 'unsupported command',
    0x01: 'invalid value',
    0x02: 'not available in the current state'
};

class MDCError extends Error {}

// The display did not reply in time to a command that was sent
class MDCTimeoutError extends MDCError {}

class MDCNakError extends MDCError {
    constructor(cmd, code) {
        super(`Display refused command 0x${hex(cmd)}: ${NAK_ERRORS[code] ?? `error code 0x${hex(code)}`}`);
        this.cmd = cmd;
        this.code = code;
    }
}

function hex(byte) {
    return byte.toString(16).toUpperCase().padStart(2, '0');
}

function checksum(bytes) {
    return bytes.reduce((sum, byte) => sum + byte, 0) % 256;
}

function packRequest(cmd, displayId, data = []) {
    const body = [cmd, displayId, data.length, ...data];
    return Buffer.from([HEADER, ...body, checksum(body)]);
}

function parseString(data) {
    return data.toString('utf8').replace(/\0+$/, '').trim();
}

class MDC {
    // host, port (1515), displayId (0), pin (optional, for Secured Protocol),
    // timeout in ms for connecting and each response (5000), idleTimeout in ms
    // before an unused connection is closed (1000), log (debug messages).
    constructor({ host, port = 1515, displayId = 0, pin, timeout = 5000, idleTimeout = 1000, log }) {
        this.host = host;
        this.port = port;
        this.displayId = displayId;
        this.pin = pin === undefined || pin === null || pin === '' ? undefined : String(pin).padStart(4, '0');
        this.timeout = timeout;
        this.idleTimeout = idleTimeout;
        this.log = log;

        this.stream = undefined;
        this.rx = Buffer.alloc(0);
        this.reader = undefined;
        this.idleTimer = undefined;
        this.queue = Promise.resolve();
    }

    // Send a command and return its response data (without the subcommand
    // byte, as none of the commands used here has one). replyTimeout, in ms,
    // overrides the timeout for the reply to this command.
    send(cmd, data = [], replyTimeout = this.timeout) {
        const result = this.queue.then(() => this.exchange(cmd, data, replyTimeout));
        this.queue = result.catch(() => undefined);
        return result;
    }

    // Status: power, volume, mute and input source in one response. Volume and
    // mute are null on displays without audio (reported as 0xFF).
    async getStatus() {
        const data = await this.send(CMD.STATUS);
        if (data.length < 4) throw new MDCError(`Short status response (${data.length} bytes)`);
        return {
            power: data[0] === 0x01,
            volume: data[1] === 0xFF ? null : data[1],
            mute: data[2] === 0xFF ? null : data[2] === 0x01,
            input: MDC.normaliseInput(data[3])
        };
    }

    // The settable input source that a reported one is a variant of
    static normaliseInput(source) {
        return INPUT_SOURCE_ALIASES[source] ?? source;
    }

    async setPower(on) {
        await this.send(CMD.POWER, [on ? 0x01 : 0x00]);
    }

    async setVolume(volume) {
        await this.send(CMD.VOLUME, [Math.max(0, Math.min(100, Math.round(volume)))]);
    }

    async setMute(mute) {
        await this.send(CMD.MUTE, [mute ? 0x01 : 0x00]);
    }

    // The display replies once it has switched, which took 4 to 5 seconds in
    // tests: replyTimeout allows for that
    async setInput(source, replyTimeout = this.timeout) {
        await this.send(CMD.INPUT_SOURCE, [source], replyTimeout);
    }

    async volumeStep(up) {
        await this.send(CMD.VOLUME_CHANGE, [up ? 0x00 : 0x01]);
    }

    async remoteKey(key) {
        await this.send(CMD.VIRTUAL_REMOTE, [key]);
    }

    async getModelName() {
        return parseString(await this.send(CMD.MODEL_NAME));
    }

    async getSerialNumber() {
        return parseString(await this.send(CMD.SERIAL_NUMBER));
    }

    async getSoftwareVersion() {
        return parseString(await this.send(CMD.SOFTWARE_VERSION));
    }

    close() {
        clearTimeout(this.idleTimer);
        const stream = this.stream;
        this.stream = undefined;
        this.rx = Buffer.alloc(0);
        if (stream) stream.destroy();
    }

    // --- Connection and framing ---

    async exchange(cmd, data, replyTimeout = this.timeout) {
        clearTimeout(this.idleTimer);
        try {
            if (!this.stream) await this.open();

            const request = packRequest(cmd, this.displayId, data);
            this.debug(`Sent ${request.toString('hex')}`);
            this.stream.write(request);

            const header = await this.read(4, replyTimeout);
            if (header[0] !== HEADER) {
                const text = Buffer.concat([header, this.rx]).toString('latin1');
                if (text.startsWith('MDCSTART')) {
                    throw new MDCError('The display uses the Secured Protocol: set its PIN in the plugin configuration');
                }
                throw new MDCError(`Unexpected response header ${header.toString('hex')}`);
            }
            if (header[1] !== RESPONSE) throw new MDCError(`Unexpected response command 0x${hex(header[1])}`);
            if (header[2] !== this.displayId && this.displayId !== 0xFE) {
                throw new MDCError(`Response from display ID ${header[2]}, expected ${this.displayId}`);
            }

            const rest = await this.read(header[3] + 1);
            const response = Buffer.concat([header, rest]);
            this.debug(`Recv ${response.toString('hex')}`);
            if (checksum(response.subarray(1, -1)) !== response[response.length - 1]) {
                throw new MDCError('Response checksum failed');
            }

            const [ack, rcmd] = [response[4], response[5]];
            const payload = response.subarray(6, -1);
            if (rcmd !== cmd) throw new MDCError(`Response for command 0x${hex(rcmd)}, expected 0x${hex(cmd)}`);
            if (ack === NAK) throw new MDCNakError(cmd, payload[0]);
            if (ack !== ACK) throw new MDCError(`Unexpected ACK/NAK 0x${hex(ack)}`);

            this.idleTimer = setTimeout(() => this.close(), this.idleTimeout);
            return payload;
        } catch (error) {
            // After a failure the stream may be out of step: start afresh
            this.close();
            throw error;
        }
    }

    async open() {
        const socket = await new Promise((resolve, reject) => {
            const socket = net.connect({ host: this.host, port: this.port });
            const timer = setTimeout(() => {
                socket.destroy();
                reject(Object.assign(new MDCError(`Connect to ${this.host}:${this.port} timed out`), { code: 'ETIMEDOUT' }));
            }, this.timeout);
            socket.once('connect', () => {
                clearTimeout(timer);
                socket.removeAllListeners('error');
                resolve(socket);
            });
            socket.once('error', error => {
                clearTimeout(timer);
                reject(error);
            });
        });
        socket.setNoDelay(true);
        this.attach(socket);
        this.debug(`Connected to ${this.host}:${this.port}`);

        if (this.pin) await this.startTls(socket);
    }

    // Secured Protocol: the display sends MDCSTART<<TLS>>, the TLS session is
    // set up (the display's certificate is self-signed), the PIN is sent, and
    // the display answers MDCAUTH<<PASS>> or MDCAUTH<<FAIL:xxxx>>.
    async startTls(socket) {
        const start = (await this.read(15)).toString('latin1');
        if (start !== 'MDCSTART<<TLS>>') {
            throw new MDCError('The display did not start TLS: turn on its Secured Protocol, or remove the PIN from the plugin configuration');
        }

        this.detach(socket);
        const secure = await new Promise((resolve, reject) => {
            const secure = tls.connect({
                socket,
                rejectUnauthorized: false,
                checkServerIdentity: () => undefined,
                minVersion: 'TLSv1',
                ciphers: 'DEFAULT:@SECLEVEL=0'
            });
            const timer = setTimeout(() => {
                secure.destroy();
                reject(new MDCError('TLS handshake timed out'));
            }, this.timeout);
            secure.once('secureConnect', () => {
                clearTimeout(timer);
                secure.removeAllListeners('error');
                resolve(secure);
            });
            secure.once('error', error => {
                clearTimeout(timer);
                reject(error);
            });
        });
        this.attach(secure);
        this.debug('TLS established');

        secure.write(this.pin);
        let auth = (await this.read(15)).toString('latin1');
        if (auth === 'MDCAUTH<<PASS>>') return;
        if (auth.startsWith('MDCAUTH<<FAIL:')) {
            auth += (await this.read(5)).toString('latin1');
            throw new MDCError(`PIN not accepted by the display (${auth})`);
        }
        throw new MDCError(`Unexpected TLS authentication response ${JSON.stringify(auth)}`);
    }

    attach(stream) {
        this.stream = stream;
        this.rx = Buffer.alloc(0);
        this.onData = chunk => {
            this.rx = Buffer.concat([this.rx, chunk]);
            this.deliver();
        };
        this.onError = error => this.fail(error);
        this.onClose = () => this.fail(new MDCError('Connection closed by the display'));
        stream.on('data', this.onData);
        stream.on('error', this.onError);
        stream.on('close', this.onClose);
    }

    detach(stream) {
        stream.off('data', this.onData);
        stream.off('error', this.onError);
        stream.off('close', this.onClose);
    }

    // Read exactly count bytes
    read(count, timeout = this.timeout) {
        return new Promise((resolve, reject) => {
            if (!this.stream) {
                reject(new MDCError('Not connected'));
                return;
            }
            const timer = setTimeout(() => {
                this.reader = undefined;
                reject(new MDCTimeoutError('Timed out waiting for the display to respond'));
            }, timeout);
            this.reader = { count, resolve, reject, timer };
            this.deliver();
        });
    }

    deliver() {
        const reader = this.reader;
        if (!reader || this.rx.length < reader.count) return;
        this.reader = undefined;
        clearTimeout(reader.timer);
        const data = this.rx.subarray(0, reader.count);
        this.rx = this.rx.subarray(reader.count);
        reader.resolve(data);
    }

    fail(error) {
        const stream = this.stream;
        this.stream = undefined;
        clearTimeout(this.idleTimer);
        if (stream) {
            this.detach(stream);
            stream.destroy();
        }
        const reader = this.reader;
        this.reader = undefined;
        if (reader) {
            clearTimeout(reader.timer);
            reader.reject(error);
        }
    }

    debug(message) {
        if (this.log) this.log.debug(`[MDC ${this.host}] ${message}`);
    }
}

module.exports = { MDC, MDCError, MDCNakError, MDCTimeoutError, CMD, INPUT_SOURCES, KEYS, packRequest, checksum };
