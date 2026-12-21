// wireless/protocol.js - wireless sensor protocol (WirelessProtocol.h)
// SLIP packets with a channel byte: 'A' replies, 'B' events, 'C' data, 'E' battery/temp, 'F' gyro/accel.
// Replies and events are text "name,index,result[,args]"; data and motion are binary.
import * as D from './defs.js?v=8';

const enc = new TextEncoder(), dec = new TextDecoder();

// Same time base as C# DateTime.Now.Ticks / 10000 (local time, ms since 0001-01-01): the device
// time sync uses it.
export function dotNetNowMs() {
    const now = Date.now();
    return now - new Date(now).getTimezoneOffset() * 60000 + 62135596800000;
}

const isHex = (s) => /^[0-9A-Fa-f]+$/.test(s);
export const fromHex = (s) => (isHex(s) && s.length <= 8) ? parseInt(s, 16) : -1;
const fromHex64 = (s) => (isHex(s) && s.length <= 16) ? BigInt('0x' + s) : null;
export const hex = (v, width = 0) => v.toString(16).toUpperCase().padStart(width, '0');

// Text before ",,", NULs removed, split on ',', empty fields dropped.
export function splitFields(payload) {
    let s = dec.decode(payload);
    const raw = s.indexOf(',,');
    if (raw >= 0) s = s.slice(0, raw);
    return s.replace(/\0/g, '').split(',').map(f => f.trim()).filter(f => f.length > 0);
}

const KNOWN = new Set(['Ping', 'Stream', 'SpiWrite', 'SpiRead', 'GetDeviceInfo', 'SetDeviceInfo', 'SetDeviceId',
    'SetModelNumber', 'SetMode', 'SetPhy', 'Disconnect', 'SusspendBLE', 'getSysInfo', 'VibratorAction',
    'SyncPulseEnable', 'SetFilter', 'FormatStorage', 'OpenNewRecordSession', 'CloseRecordSession',
    'GetRecordSessionInfo', 'ReadRecordSession', 'GetStorageStatus', 'Upload', 'CancelUpload', 'CancelFormat',
    'SetNotchFilterConfig', 'ConfigTapRecognation', 'EnableGyroAccSync', 'ConfigStream', 'LatencyReportEnable',
    'ConnectionReady', 'GetConfigStream', 'SetLOFF', 'SetDeviceKey', 'FlashTest', 'DisablePowerManegementAutoTimeout',
    'Reboot', 'RebootBootloaderMode', 'GetFwVersion', 'evtError', 'evtSystem', 'evtConfirm', 'evtAsync', 'ATPing',
    'ATGetCurrentInterface']);

////////////////////////////////////////////////////////////////////////////// encoders
export function encodeSlip(channel, text) {
    const body = enc.encode(text), out = [D.SLIP_END];
    const put = (b) => {
        if (b === D.SLIP_END) out.push(D.SLIP_ESC, D.SLIP_ESC_END);
        else if (b === D.SLIP_ESC) out.push(D.SLIP_ESC, D.SLIP_ESC_ESC);
        else out.push(b);
    };
    put(channel);
    for (const b of body) put(b);
    out.push(D.SLIP_END);
    return new Uint8Array(out);
}
export function encodeCommand(name, index, args) {
    let text = name + ',' + hex(index & 0xFF, 2);
    if (args) text += ',' + args;
    return encodeSlip(D.CH.COMMAND, text);
}
export function encodeEventAck(ev) {
    return encodeSlip(D.CH.EVENT, ev.fields[0] + ',' + hex(ev.index) + ',' + hex(ev.result));
}

////////////////////////////////////////////////////////////////////////////// reply parsers
// ConfigStream reply: name,idx,res,ProtocolVersion,ADCRate,BitPerSec,SelChannels,GyroRate,
//   SamplePerFrame,SamplePerPacket,PacketPerFrame,TxBuf,LoopDelay,RMSDiv,RMSWin,BattRate,Mode[,Periph]
export function parseStreamConfig(f) {
    const c = { valid: false };
    if (f.length < 17) return c;
    c.adcRate = fromHex(f[4]);
    c.selChannels = parseInt(f[6], 10) || 0;
    c.gyroRate = fromHex(f[7]);
    c.samplesPerFrame = fromHex(f[8]);
    c.samplesPerPacket = fromHex(f[9]);
    c.packetsPerFrameField = fromHex(f[10]);
    c.rmsDivider = Math.max(1, fromHex(f[13]));
    c.batteryTempRate = fromHex(f[15]);
    c.valid = c.adcRate > 0 && c.samplesPerPacket > 0 && c.samplesPerFrame > 0;
    if (!c.valid) return c;
    const perFrame = (c.samplesPerFrame % c.samplesPerPacket === 0) ? c.samplesPerFrame / c.samplesPerPacket : c.packetsPerFrameField + 1;
    c.packetsPerFrame = Math.max(1, perFrame);
    return c;
}
export const sampleRate = (c) => (c && c.valid && c.rmsDivider > 0) ? c.adcRate / c.rmsDivider : 0;
export const channelA = (c) => (c.selChannels & 1) !== 0;
export const channelB = (c) => (c.selChannels & 2) !== 0;

// getSysInfo reply / evtSystem SysTick: sys info fields from offset 3
export function parseSysInfo(f, hostRxMs) {
    const s = { valid: false };
    if (f.length < 18) return s;
    s.valid = true;
    s.charging = f[3 + 10] === '1';
    const batt = fromHex(f[3 + 8]), temp = fromHex(f[3 + 9]);
    if (batt >= 0 && temp >= 0) { s.batteryValid = true; s.batteryRaw = (batt << 16) >> 16; s.temperatureRaw = (temp << 16) >> 16; }
    const ts = fromHex64(f[3 + 12]);
    if (ts !== null && ts !== 0n) { s.timeErrorValid = true; s.timeError = BigInt(Math.round(hostRxMs)) - ts; }
    const token = fromHex(f[3 + 13]);
    s.revSyncToken = token >= 0 ? (token & 0xFF) : 0xFF;
    s.reverseSynced = f[3 + 14] === '1';
    return s;
}

////////////////////////////////////////////////////////////////////////////// decoder
export class WirelessProtocol {
    constructor() {
        this.running = false;
        this.queue = [];
        this.slipBuf = new Uint8Array(D.SLIP_MAX_PACKET + 1);
        this.reset();
    }
    reset() {
        this.slipState = 0;
        this.slipLen = 0;
        this.slipChannel = 0;
        this.resetStreamTracking();
    }
    start() { this.acceptStream = false; this.cfg = { valid: false }; this.reset(); this.running = true; this.queue = []; }
    stop() { this.acceptStream = false; this.reset(); this.running = false; }
    // new stream: call before sending "Stream"
    startStream(cfg) {
        this.cfg = cfg;
        this.resetStreamTracking();
        this.acceptStream = !!cfg.valid;
    }
    stopStream() { this.acceptStream = false; }
    resetStreamTracking() {
        this.haveFrame = false;
        this.frame = 0;
        this.packetsInFrame = 0;
        this.streamPos = 0;
        this.frameEstimated = false;
        this.lastMotionIndex = -1;
    }
    takeFrames() { const q = this.queue; this.queue = []; return q; }

    push(bytes) {
        if (!this.running) return;
        const hostRxMs = dotNetNowMs();
        for (let i = 0; i < bytes.length; ++i) {
            const b = bytes[i];
            switch (this.slipState) {
                case 0: if (b === D.SLIP_END) this.slipState = 1; break;
                case 1:
                    if (b === D.SLIP_END) break;
                    this.slipChannel = b; this.slipLen = 0; this.slipState = 2;
                    break;
                case 2:
                    if (b === D.SLIP_ESC) this.slipState = 3;
                    else if (b === D.SLIP_END) {
                        this.slipState = 0;
                        this.onPacket(this.slipChannel, this.slipBuf.slice(0, this.slipLen), hostRxMs);
                    }
                    else this.slipBuf[this.slipLen++] = b;
                    break;
                case 3:
                    if (b === D.SLIP_ESC_END) this.slipBuf[this.slipLen++] = D.SLIP_END;
                    else if (b === D.SLIP_ESC_ESC) this.slipBuf[this.slipLen++] = D.SLIP_ESC;
                    this.slipState = 2;
                    break;
            }
            if (this.slipLen > D.SLIP_MAX_PACKET) { this.slipLen = 0; this.slipState = 0; }
        }
    }

    onPacket(channel, p, hostRxMs) {
        switch (channel) {
            case D.CH.STREAM: this.parseStream(p, hostRxMs); break;
            case D.CH.GYRO_ACCEL: this.parseMotion(p, hostRxMs); break;
            case D.CH.BATTERY_TEMP: this.parseStatus(p, hostRxMs); break;
            case D.CH.COMMAND: {
                const f = splitFields(p);
                if (f.length < 2) break;
                this.queue.push({ kind: 'reply', hostRxMs, index: fromHex(f[1]), result: f.length >= 3 ? fromHex(f[2]) : -1, fields: f });
                break;
            }
            case D.CH.EVENT: {
                const f = splitFields(p);
                if (f.length < 3) break;
                const index = fromHex(f[1]), result = fromHex(f[2]);
                this.queue.push({
                    kind: 'event', hostRxMs, index, result, fields: f,
                    isSysTick: f[0] === 'evtSystem' && result === D.EVT_SYSTICK,
                    needsAck: index >= 0 && result >= 0 && KNOWN.has(f[0]),
                });
                break;
            }
        }
    }

    // Data packet: a frame = 1 packet with an 8-byte header (frame index, time stamp) + N packets
    // without header. Losses are detected at every header, and when more packets arrive than a
    // frame holds (next header lost: position estimated).
    parseStream(p, hostRxMs) {
        const cfg = this.cfg;
        if (!cfg || !cfg.valid || !this.acceptStream) return;
        const bytesPerSample = cfg.rmsDivider > 1 ? 4 : 2;
        const packetSize = bytesPerSample * cfg.samplesPerPacket, framePacketSize = packetSize + 8;
        if (p.length !== packetSize && p.length !== framePacketSize) return;
        const spf = cfg.samplesPerFrame, spp = cfg.samplesPerPacket;
        const chA = channelA(cfg), chB = channelB(cfg);
        const perChannel = (chA ? 1 : 0) + (chB ? 1 : 0) || 1;
        const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
        const fr = { kind: 'data', hostRxMs, channelA: [], channelB: [], lostSamples: 0, isFrameStart: false, positionEstimated: false, deviceTimestamp: 0 };
        let offset = 0, pos = 0, lostValues = 0;
        if (p.length === framePacketSize) {
            const frameIndex = dv.getUint32(0, true), ts = dv.getUint32(4, true);
            const announced = frameIndex * spf;
            if (this.haveFrame && announced >= this.streamPos) lostValues = announced - this.streamPos;
            this.haveFrame = true;
            this.frame = frameIndex;
            this.packetsInFrame = 1;
            this.frameEstimated = false;
            pos = announced;
            fr.isFrameStart = true;
            fr.deviceTimestamp = ts;
            offset = 8;
        }
        else {
            if (!this.haveFrame) return;
            if (this.packetsInFrame >= cfg.packetsPerFrame) {
                ++this.frame;
                this.packetsInFrame = 1;
                this.frameEstimated = true;
                const assumed = this.frame * spf + spp;
                lostValues = assumed > this.streamPos ? assumed - this.streamPos : 0;
                pos = assumed;
            }
            else pos = this.streamPos;
            ++this.packetsInFrame;
            fr.positionEstimated = this.frameEstimated;
        }
        this.streamPos = pos + spp;
        fr.frameIndex = this.frame;
        fr.samplePosition = Math.floor(pos / perChannel);
        const read = (i) => bytesPerSample === 2 ? dv.getInt16(i, true) : dv.getFloat32(i, true);
        for (let i = offset; i < p.length;) {
            if (chA) { if (p.length - i < bytesPerSample) break; fr.channelA.push(read(i)); i += bytesPerSample; }
            if (chB) { if (p.length - i < bytesPerSample) break; fr.channelB.push(read(i)); i += bytesPerSample; }
            if (!chA && !chB) break;
        }
        fr.lostSamples = Math.floor(lostValues / perChannel);
        this.queue.push(fr);
    }

    // 0..5 gyro X,Y,Z, 6..11 accel X,Y,Z (int16 LE), 12..15 packet index (uint32 LE), then
    // tap register (17 bytes) or time stamp + tap register (20/21 bytes)
    parseMotion(b, hostRxMs) {
        if (b.length < 16 || !this.acceptStream) return;
        const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
        const fr = { kind: 'motion', hostRxMs, gyro: [], accel: [], lostPackets: 0, hasTimestamp: false, tapRegister: -1 };
        for (let k = 0; k < 3; ++k) { fr.gyro.push(dv.getInt16(2 * k, true)); fr.accel.push(dv.getInt16(6 + 2 * k, true)); }
        fr.packetIndex = dv.getUint32(12, true);
        if (b.length >= 20) { fr.hasTimestamp = true; fr.timestamp = dv.getUint32(16, true); if (b.length >= 21) fr.tapRegister = b[20]; }
        else if (b.length === 17) fr.tapRegister = b[16];
        if (this.lastMotionIndex !== -1) {
            if (fr.packetIndex === this.lastMotionIndex) return;            // duplicate
            if (fr.packetIndex > this.lastMotionIndex) fr.lostPackets = fr.packetIndex - this.lastMotionIndex - 1;
        }
        this.lastMotionIndex = fr.packetIndex;
        this.queue.push(fr);
    }

    // 0..1 temperature, 2..3 battery (int16), 4 = a2, 6 = a1, 8 = a0
    parseStatus(b, hostRxMs) {
        if (b.length < 4) return;
        const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
        const fr = { kind: 'status', hostRxMs, temperatureRaw: dv.getInt16(0, true), batteryRaw: dv.getInt16(2, true), adsStatusValid: false };
        if (b.length >= 9) {
            const a2 = b[4], a1 = b[6], a0 = b[8];
            if ((a2 & 0xF0) === 0xC0) {
                fr.adsStatusValid = true;
                fr.adsStatus = [a0, a1, a2];
                fr.leadOff = ((a2 & 0x0F) << 1) | ((a1 & 0x80) >> 7);
            }
        }
        this.queue.push(fr);
    }
}
