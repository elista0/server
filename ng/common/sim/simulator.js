// sim/simulator.js - simulated TPS and wireless sensors behind a fake Web Bluetooth device.
// They speak the real protocols (encrypted TPS frames; SLIP commands, replies, data and motion
// packets), so the library and the monitor can be tested without hardware.
//
//   import { createSimDevice } from './sim/simulator.js?v=8';
//   const bt = createSimDevice({ kind: 'EMG', name: 'WM000101', ppm: 40, loss: 0.001 });
//   const params = NG.paramsFromDevice(bt);  ...  session.addDevice(params, 0)
import { GattProfile, COMPANY_ID } from '../ngdevices/constants.js?v=8';
import { nextSeed, RR, TPS_KEYS } from '../ngdevices/tps/protocol.js?v=8';
import { encodeSlip, splitFields, hex, dotNetNowMs } from '../ngdevices/wireless/protocol.js?v=8';
import * as D from '../ngdevices/wireless/defs.js?v=8';

const delay = (ms) => new Promise(r => setTimeout(r, ms));

////////////////////////////////////////////////////////////////////////////// fake GATT
class SimCharacteristic extends EventTarget {
    constructor(uuid, props, onWrite) { super(); this.uuid = uuid; this.properties = props; this.onWrite = onWrite; this.notifying = false; this.value = null; }
    async startNotifications() { await delay(5); this.notifying = true; return this; }
    async stopNotifications() { await delay(5); this.notifying = false; return this; }
    async writeValueWithResponse(bytes) { await delay(3); this.onWrite(new Uint8Array(bytes.buffer ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes)); }
    async writeValueWithoutResponse(bytes) { return this.writeValueWithResponse(bytes); }
    async writeValue(bytes) { return this.writeValueWithResponse(bytes); }
    notify(bytes) {
        if (!this.notifying) return;
        this.value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.dispatchEvent(new Event('characteristicvaluechanged'));
    }
}
class SimDevice extends EventTarget {
    constructor(name, variant, sensor) {
        super();
        this.name = name;
        this.id = 'sim-' + name;
        this.sensor = sensor;
        this.variant = variant;
        this.notifyChar = new SimCharacteristic(variant.notify, { notify: true }, () => { });
        this.writeChar = new SimCharacteristic(variant.write, { write: true }, (b) => sensor.onWrite(b));
        const dev = this;
        this.connectedFlag = false;
        this.gatt = {
            get connected() { return dev.connectedFlag; },
            async connect() {
                await delay(150);
                if (dev.sensor.offline) throw new Error('device unreachable');
                dev.connectedFlag = true;
                dev.sensor.onConnect();
                return this;
            },
            disconnect() { if (dev.connectedFlag) dev.drop(); },
            async getPrimaryService(uuid) {
                if (!dev.connectedFlag) throw new Error('not connected');
                if (uuid !== variant.service) throw new Error('service not found');
                return {
                    async getCharacteristic(c) {
                        if (c === variant.notify) return dev.notifyChar;
                        if (c === variant.write) return dev.writeChar;
                        throw new Error('characteristic not found');
                    },
                };
            },
        };
    }
    drop() {
        this.connectedFlag = false;
        this.notifyChar.notifying = false;
        this.sensor.onDisconnect();
        this.dispatchEvent(new Event('gattserverdisconnected'));
    }
    notify(bytes) { if (this.connectedFlag) this.notifyChar.notify(bytes); }
    async watchAdvertisements() {
        clearInterval(this.advTimer);
        this.advTimer = setInterval(() => {
            const e = new Event('advertisementreceived');
            e.rssi = -55 - Math.round(Math.random() * 15);
            e.manufacturerData = this.sensor.manufacturerData();
            this.dispatchEvent(e);
        }, 150);
    }
    unwatchAdvertisements() { clearInterval(this.advTimer); }
    // test helper: the device goes out of range for 'ms'
    outage(ms) {
        this.sensor.offline = true;
        if (this.connectedFlag) this.drop();
        setTimeout(() => { this.sensor.offline = false; }, ms);
    }
}

////////////////////////////////////////////////////////////////////////////// TPS sensor
// 300 frames/s, 8 bytes each, sent 5 frames per notification. Round robin per 20 frames:
// ACC1/ACC2 every 4 frames (75 Hz), SC and temperature once (15 Hz), the rest rotates.
class TpsSensor {
    constructor(opts) {
        this.ppm = opts.ppm || 0;
        this.loss = opts.loss || 0;
        this.serial = 'SA' + (opts.name || 'TPS000000').replace(/\D/g, '').padStart(6, '0').slice(-6);
        this.offline = false;
        this.poly = TPS_KEYS.get(1);
        this.reset();
    }
    reset() { this.fc = 0; this.frameCount = 0; this.k = 0; this.pair = 0; this.lfsr = 0x12345678; this.pending = []; this.t = 0; this.produced = 0; }
    manufacturerData() { return new Map(); }
    onConnect() { this.reset(); this.t0 = performance.now(); clearInterval(this.timer); this.timer = setInterval(() => this.run(), 17); }
    onDisconnect() { clearInterval(this.timer); }
    onWrite() { }
    rrSlot() {
        const k = this.k % 20;
        if (k % 4 === 0) return RR.ACC_DATA1;
        if (k % 4 === 1) return RR.ACC_DATA2;
        if (k === 2) return RR.RAW_SC;
        if (k === 3) return RR.RAW_TEMP;
        const pairs = [[RR.ENC_SEED1, RR.ENC_SEED2], [RR.ENC_INDEX, RR.FRAME_COUNT], [RR.SN1, RR.SN2], [RR.SN3, RR.SN4], [RR.BATT_LEVEL, RR.EMPTY], [RR.BVP_BIAS, RR.APP_FLAGS]];
        const p = pairs[Math.floor(this.pair / 2) % pairs.length];
        return p[this.pair % 2];
    }
    accWords(t) {
        const g = (v) => Math.max(-511, Math.min(511, Math.round(v * 64))) & 0x3FF;
        const x = g(0.1 * Math.sin(2 * Math.PI * 0.3 * t)), y = g(0.05 * Math.cos(2 * Math.PI * 0.2 * t)), z = g(1 + 0.02 * Math.sin(2 * Math.PI * 1.1 * t));
        const d1 = ((x & 0xFF) << 8) | (y & 0xFF);
        const d2 = ((z & 0xFF) << 8) | (x >> 8) | ((y >> 8) << 2) | ((z >> 8) << 4);
        return [d1, d2];
    }
    frame() {
        const t = this.t;
        const rr = this.rrSlot();
        let value = 0;
        if (rr === RR.ENC_SEED1) { this.newSeed = (Math.random() * 0xFFFFFFFF) >>> 0; value = this.newSeed >>> 16; }
        if (rr === RR.ENC_SEED2) { value = this.newSeed & 0xFFFF; this.lfsr = nextSeed(this.newSeed, this.poly); }
        // plain values
        const pulse = (t * 1.2) % 1, bvp = 50 + 30 * Math.exp(-Math.pow((pulse - 0.2) / 0.08, 2)) - 10 * pulse;
        let bvpRaw = Math.round((bvp + 25) * 15) & 0xFFFF;
        if (rr === RR.RAW_SC) value = Math.round(2700 + 150 * Math.sin(2 * Math.PI * t / 20));
        if (rr === RR.RAW_TEMP) value = Math.round(2790 + 10 * Math.sin(2 * Math.PI * t / 60));
        if (rr === RR.ACC_DATA1) { this.acc = this.accWords(t); value = this.acc[0]; }
        if (rr === RR.ACC_DATA2) value = this.acc ? this.acc[1] : 0;
        if (rr === RR.ENC_INDEX) value = 1;
        if (rr === RR.FRAME_COUNT) value = this.frameCount & 0xFFFF;
        if (rr === RR.BATT_LEVEL) value = 3950;
        if (rr === RR.BVP_BIAS) value = 120;
        const sn = (i) => (this.serial.charCodeAt(i) << 8) | this.serial.charCodeAt(i + 1);
        if (rr === RR.SN1) value = sn(0); if (rr === RR.SN2) value = sn(2); if (rr === RR.SN3) value = sn(4); if (rr === RR.SN4) value = sn(6);
        // encryption: BVP always, then the encrypted fields
        bvpRaw ^= this.lfsr & 0xFFFF; this.lfsr = nextSeed(this.lfsr, this.poly);
        if (rr === RR.RAW_SC || rr === RR.RAW_TEMP || rr === RR.ACC_DATA1 || rr === RR.ACC_DATA2) { value ^= this.lfsr & 0xFFFF; this.lfsr = nextSeed(this.lfsr, this.poly); }
        const b = [0, bvpRaw & 0xFF, bvpRaw >> 8, value & 0xFF, (value >> 8) & 0xFF, rr, this.fc];
        b.push((256 - ((b[1] + b[2] + b[3] + b[4] + b[5] + b[6]) & 0xFF)) & 0xFF);
        this.fc = (this.fc + 1) & 0xFF;
        this.frameCount++;
        this.k++;
        if (rr !== RR.ACC_DATA1 && rr !== RR.ACC_DATA2 && rr !== RR.RAW_SC && rr !== RR.RAW_TEMP) this.pair++;
        return b;
    }
    run() {
        if (!this.device) return;
        const elapsed = (performance.now() - this.t0) / 1000;
        const due = Math.floor(elapsed * 300 * (1 + this.ppm * 1e-6));
        while (this.produced < due) {
            this.t = this.produced / 300;
            const f = this.frame();
            this.produced++;
            if (this.loss && Math.random() < this.loss) continue;      // lost frame
            this.pending.push(...f);
            if (this.pending.length >= 40) { this.device.notify(new Uint8Array(this.pending)); this.pending = []; }
        }
    }
}

////////////////////////////////////////////////////////////////////////////// wireless sensor
const MODE_RATE = { EMG: 2000, EKG: 500, EEG: 500 };
const MODE_SEL = { EMG: 2, EKG: 3, EEG: 2 };
const MODE_CFG = { EMG: 0, EKG: 1, EEG: 3 };

class WirelessSensor {
    constructor(opts) {
        this.kind = opts.kind;
        this.ppm = opts.ppm || 0;
        this.loss = opts.loss || 0;
        this.offline = false;
        this.rate = MODE_RATE[this.kind];
        this.sel = MODE_SEL[this.kind];
        this.spp = 32;            // values per packet (both channels interleaved)
        this.spf = 128;           // values per frame
        this.deviceMs0 = Math.round(Math.random() * 1e6);
    }
    manufacturerData() {
        const b = new Uint8Array([0x57, 0x45, 0x78, 2, MODE_CFG[this.kind], 1, 2, 3, 4, 7]);
        return new Map([[COMPANY_ID, new DataView(b.buffer)]]);
    }
    deviceNowMs() { return this.deviceMs0 + (performance.now() - this.boot) * (1 + this.ppm * 1e-6); }
    onConnect() { this.boot = this.boot || performance.now(); this.synced = false; this.token = 0x10; this.streaming = false; this.rx = []; }
    onDisconnect() { this.stopStream(); }
    send(channel, text) { this.device.notify(encodeSlip(channel, text)); }
    sendBinary(channel, bytes) {
        const out = [D.SLIP_END];
        const put = (b) => { if (b === D.SLIP_END) out.push(D.SLIP_ESC, D.SLIP_ESC_END); else if (b === D.SLIP_ESC) out.push(D.SLIP_ESC, D.SLIP_ESC_ESC); else out.push(b); };
        put(channel);
        for (const b of bytes) put(b);
        out.push(D.SLIP_END);
        this.device.notify(new Uint8Array(out));
    }
    // SLIP decode of the host's writes
    onWrite(bytes) {
        for (const b of bytes) {
            if (b === D.SLIP_END) { if (this.rx.length) this.onPacket(this.rx); this.rx = []; }
            else this.rx.push(b);
        }
    }
    onPacket(raw) {
        const p = [];
        for (let i = 0; i < raw.length; ++i) {
            if (raw[i] === D.SLIP_ESC) { i++; p.push(raw[i] === D.SLIP_ESC_END ? D.SLIP_END : D.SLIP_ESC); }
            else p.push(raw[i]);
        }
        if (p[0] !== D.CH.COMMAND) return;                       // event acks etc.
        const f = splitFields(new Uint8Array(p.slice(1)));
        const [name, idx] = f;
        const reply = (...fields) => setTimeout(() => this.device.connectedFlag && this.send(D.CH.COMMAND, [name, idx, ...fields].join(',')), 8);
        switch (name) {
            case 'ConnectionReady': reply(/^[0-9A-Fa-f]{32}$/.test(f[2] || '') ? 0 : 1); break;
            case 'getSysInfo': {
                if (f[2] === '0' && f.length >= 4) { this.synced = true; this.token = parseInt(f[f.length - 2], 16) || this.token; }
                const ts = BigInt(Math.round(dotNetNowMs() - 3)).toString(16).toUpperCase();
                reply(0, '1', '2', '3', '4', '5', '6', '7', '8', hex(4100 * 1.85 | 0), hex(120), '0', '0', ts, hex(this.token, 2), this.synced ? '1' : '0');
                break;
            }
            case 'GetDeviceInfo': reply(0, this.device.name, 'SIM', '1.0', 'HW2', 'FW7', '0'); break;
            case 'ConfigStream':
                reply(0, '2', hex(this.rate), '0', String(this.sel), hex(100), hex(this.spf), hex(this.spp), hex(this.spf / this.spp), '8', 'FF', '1', '1', '1', String(MODE_CFG[this.kind]));
                break;
            case 'Stream':
                reply(0);
                if (f[2] && f[2] !== '0') this.startStream(); else this.stopStream();
                break;
            case 'Disconnect': reply(0); setTimeout(() => this.device.connectedFlag && this.device.drop(), 30); break;
            default: reply(0);
        }
    }
    startStream() {
        this.stopStream();
        this.streaming = true;
        this.t0 = performance.now();
        this.values = 0;          // values produced (both channels interleaved)
        this.frameIndex = 0;
        this.motionIndex = 0;
        this.motions = 0;
        this.tsBase = dotNetNowMs();      // device clock after the reverse time sync
        this.timer = setInterval(() => this.run(), 10);
        this.statusTimer = setInterval(() => {
            const b = new Uint8Array(10), dv = new DataView(b.buffer);
            dv.setInt16(0, 120, true); dv.setInt16(2, 7400, true);
            this.sendBinary(D.CH.BATTERY_TEMP, b);
        }, 1000);
    }
    stopStream() { this.streaming = false; clearInterval(this.timer); clearInterval(this.statusTimer); }
    sample(ch, t) {
        if (this.kind === 'EMG') {
            // if a drive function is supplied (e.g. a game), the muscle effort follows it (0..1);
            // otherwise auto-bursts 1.5 s every 4 s
            const level = this.drive ? Math.max(0, Math.min(1, this.drive())) : ((t % 4) < 1.5 ? 1 : 0.08);
            const amp = 60 + 2600 * level * level;                       // rest noise floor + effort
            return Math.round((Math.random() * 2 - 1) * amp);
        }
        if (this.kind === 'EEG') return Math.round(200 * Math.sin(2 * Math.PI * 10 * t) + 80 * (Math.random() * 2 - 1));
        if (ch === 0) return Math.round(300 * Math.sin(2 * Math.PI * 0.25 * t));                // respiration
        const ph = (t * 1.1) % 1;                                                                  // EKG
        return Math.round(30000 * Math.exp(-Math.pow((ph - 0.3) / 0.012, 2)) - 4000 * Math.exp(-Math.pow((ph - 0.36) / 0.02, 2)) + 5000 * Math.exp(-Math.pow((ph - 0.6) / 0.05, 2)));
    }
    run() {
        if (!this.streaming || !this.device.connectedFlag) return;
        const elapsed = (performance.now() - this.t0) / 1000 * (1 + this.ppm * 1e-6);
        const nch = this.sel === 3 ? 2 : 1;
        const dueValues = Math.floor(elapsed * this.rate) * nch;
        while (this.values + this.spp <= dueValues) {
            const header = this.values % this.spf === 0;
            const bytes = new Uint8Array(this.spp * 2 + (header ? 8 : 0));
            const dv = new DataView(bytes.buffer);
            let o = 0;
            if (header) {
                dv.setUint32(0, this.values / this.spf, true);
                dv.setUint32(4, Math.round(this.tsBase + this.values / nch / this.rate * 1000) % 4294967296, true);
                o = 8;
            }
            for (let i = 0; i < this.spp; ++i) {
                const n = this.values + i, ch = nch === 2 ? n % 2 : 1, t = Math.floor(n / nch) / this.rate;
                dv.setInt16(o + 2 * i, this.sample(ch, t), true);
            }
            this.values += this.spp;
            if (this.loss && Math.random() < this.loss) continue;
            this.sendBinary(D.CH.STREAM, bytes);
        }
        const dueMotion = Math.floor(elapsed * 100);
        while (this.motions < dueMotion) {
            const t = this.motions / 100;
            const b = new Uint8Array(17), dv = new DataView(b.buffer);
            dv.setInt16(0, Math.round(200 * Math.sin(2 * Math.PI * 0.5 * t)), true);
            dv.setInt16(2, Math.round(100 * Math.cos(2 * Math.PI * 0.3 * t)), true);
            dv.setInt16(4, 0, true);
            dv.setInt16(6, Math.round(400 * Math.sin(2 * Math.PI * 0.2 * t)), true);
            dv.setInt16(8, 0, true);
            dv.setInt16(10, 4096, true);
            dv.setUint32(12, this.motionIndex++, true);
            this.motions++;
            if (this.loss && Math.random() < this.loss) continue;
            this.sendBinary(D.CH.GYRO_ACCEL, b);
        }
    }
}

////////////////////////////////////////////////////////////////////////////// factory
// kind: 'TPS' | 'EMG' | 'EKG' | 'EEG'; ppm: clock error; loss: fraction of packets lost
export function createSimDevice({ kind = 'TPS', name, ppm = 0, loss = 0, drive = null } = {}) {
    const isTps = kind === 'TPS';
    name = name || (isTps ? 'TPS' + String(100000 + Math.floor(Math.random() * 899999)) : (kind === 'EMG' ? 'WM' : 'WE') + String(Math.floor(Math.random() * 999999)).padStart(6, '0'));
    const sensor = isTps ? new TpsSensor({ name, ppm, loss }) : new WirelessSensor({ kind, ppm, loss });
    if (!isTps) sensor.drive = drive;
    const variant = isTps ? GattProfile.TPS[1] : GattProfile.Wireless[0];
    const dev = new SimDevice(name, variant, sensor);
    sensor.device = dev;
    dev.simulated = true;
    return dev;
}
