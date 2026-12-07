// session.js - session of TPS and wireless devices (session.h)
//
// Devices are grouped: TPS devices sync among themselves, wireless sensors among themselves.
// A group's data is accepted only while all its devices are synced; every change of a group's
// sync flushes that group. Each connected channel has a buffer at the session rate; the
// application reads it with getAvailableData / getData. State changes are reported through the
// callback given to the constructor: onStateChange(deviceHandle, State.*).
import { Err, State, DeviceType, tickMs } from './constants.js?v=8';
import { CircularBuffer } from './circularBuffer.js?v=8';
import { TpsDevice } from './tps/device.js?v=8';
import { FrameError } from './tps/protocol.js?v=8';
import { TpsRateConverter, TPS_RATES } from './tps/rateConverter.js?v=8';
import { WirelessDevice } from './wireless/device.js?v=8';
import { WirelessChannelProcessor } from './wireless/channelProcessor.js?v=8';
import { WirelessRateConverter } from './wireless/rateConverter.js?v=8';
import { modeFromConfigModel, WMode } from './wireless/defs.js?v=8';
import { DriftControl } from './driftControl.js?v=8';
import { linkProfile } from './config.js?v=8';

const SessionState = { Idle: 0, Started: 1, Paused: 2, Resumed: 3, Stopped: 4 };
const GroupTPS = 0, GroupWireless = 1;
const MAX_ALIGN_MS = 2000;

export class Session {
    constructor(onStateChange) {
        this.onStateChange = onStateChange || (() => { });
        this.state = SessionState.Idle;
        this.devices = new Map();        // handle -> { handle, params, device, inUse, lastFrameTick, channelsInSession }
        this.channels = new Map();       // channelHandle -> { deviceHandle, handle, index, buffer, sampleRate, samples, adjustedTime, drift }
        this.reverse = new Map();        // deviceHandle -> Map(index -> channelHandle)
        this.wirelessProcessors = new Map();
        this.tpsConverter = new TpsRateConverter();
        this.driftControl = new DriftControl();
        this.driftSum = new Map();
        this.driftCount = new Map();
        this.groupSync = [new Set(), new Set()];     // handles of devices NOT synced, per group
        this.groupWasSynced = [true, true];
        this.tick1S = 0;
        this.tickTimer = null;
        this.stored = [];
    }

    ////////////////////////////////////////////////////////////////////// stored devices
    storeDevice(params) { this.stored.push(params); }
    getStoredDevices() { return [...this.stored]; }
    getStoredDeviceByName(name) { return this.stored.find(p => p.SerialNumber === name) || null; }

    ////////////////////////////////////////////////////////////////////// devices and channels
    // Adds a device (no connection yet: the first connectChannel connects it).
    addDevice(params, handle) {
        if (this.state !== SessionState.Idle) return Err.INVALID_OPERATION;
        for (const d of this.devices.values())
            if (d.params.SerialNumber === params.SerialNumber && d.handle !== handle) return Err.INVALID_OPERATION;
        if (!this.devices.has(handle)) {
            this.devices.set(handle, { handle, params, device: null, inUse: false, lastFrameTick: 0, channelsInSession: 0 });
            this.reverse.set(handle, new Map());
        }
        return Err.SUCCESS;
    }
    // Bit n = channel n available. TPS 0x3F; wireless 0xFE (EMG) or 0xFF (EKG/EEG; also while the mode is unknown).
    getChannelStatus(deviceHandle) {
        const d = this.devices.get(deviceHandle);
        if (!d) return { error: Err.NOT_FOUND, mask: 0 };
        if (d.params.deviceType === DeviceType.TPS) return { error: Err.SUCCESS, mask: 0x3F };
        let mode = modeFromConfigModel(d.params.ConfigModel);
        const p = this.wirelessProcessors.get(deviceHandle);
        if (p) mode = p.mode;
        return { error: Err.SUCCESS, mask: WirelessRateConverter.channelStatusMask(mode) };
    }
    // Connects a channel; the first one of a device connects the device (several seconds).
    // Resolves to { error, sampleRate, channel }.
    async connectChannel(deviceHandle, index) {
        const fail = (error) => ({ error, sampleRate: 0, channel: -1 });
        if (this.state !== SessionState.Idle && this.state !== SessionState.Stopped) return fail(Err.INVALID_OPERATION);
        const d = this.devices.get(deviceHandle);
        if (!d) return fail(Err.NOT_FOUND);
        const isTPS = d.params.deviceType === DeviceType.TPS, isWireless = d.params.deviceType === DeviceType.Wireless;
        if (!isTPS && !isWireless) return fail(Err.NOT_FOUND);
        if (isTPS && (index < 0 || index > 5)) return fail(Err.OUT_OF_RANGE);
        if (isWireless && !WirelessChannelProcessor.isValidIndex(index)) return fail(Err.OUT_OF_RANGE);
        for (const c of this.channels.values()) if (c.deviceHandle === deviceHandle && c.index === index) return fail(Err.INVALID_OPERATION);

        if (!d.device) {
            if (d.opening) { const e = await d.opening; if (e !== Err.SUCCESS) return fail(e); }
            else {
                d.opening = this.openDevice(d);
                const e = await d.opening;
                d.opening = null;
                if (e !== Err.SUCCESS) return fail(e);
            }
        }
        let rate;
        if (isTPS) rate = index === 0 ? TPS_RATES.BVP : index === 1 ? TPS_RATES.SC : index === 2 ? TPS_RATES.TEMP : TPS_RATES.ACC;
        else {
            const p = this.wirelessProcessors.get(deviceHandle);
            if (!p) return fail(Err.DEVICE_NOT_READY);
            if (!p.converter.isChannelAvailable(index) && !(p.mode === WMode.EEG && index === 0)) return fail(Err.OUT_OF_RANGE);
            rate = p.sessionRate(index);
        }
        const handle = this.channels.size;
        this.channels.set(handle, {
            deviceHandle, handle, index, sampleRate: rate, samples: 0, adjustedTime: 0, drift: 0,
            buffer: new CircularBuffer(rate * (isTPS ? 5 : 10)),
        });
        ++d.channelsInSession;
        this.reverse.get(deviceHandle).set(index, handle);
        return { error: Err.SUCCESS, sampleRate: rate, channel: handle };
    }
    // Connect + test (stream until sync). Not in use (frames ignored) until it succeeds.
    async openDevice(d) {
        const isTPS = d.params.deviceType === DeviceType.TPS;
        if (!isTPS && !linkProfile()) return Err.DEVICE_NOT_READY;
        if (!d.params.bluetoothDevice) return Err.DEVICE_NOT_READY;
        const onFrame = (dev, f) => this.frameReceived(dev, f);
        const onConn = (dev) => this.connection(dev);
        const dev = isTPS ? new TpsDevice(d.params, d.handle, onFrame, onConn) : new WirelessDevice(d.params, d.handle, onFrame, onConn);
        if (await dev.open() !== Err.SUCCESS) { d.lastError = dev.lastError || 'connection failed'; await dev.close(); return Err.DEVICE_NOT_READY; }
        if (await dev.largeTest(true) !== Err.SUCCESS) { d.lastError = dev.lastError || 'no valid data from the device'; await dev.close(); return Err.DEVICE_NOT_READY; }
        d.device = dev;
        if (isTPS) this.tpsConverter.addDevice(d.handle);
        else this.wirelessProcessors.set(d.handle, new WirelessChannelProcessor(dev.getMode()));
        d.inUse = true;
        return Err.SUCCESS;
    }
    getDeviceBattery(deviceHandle) {
        const d = this.devices.get(deviceHandle);
        if (!d) return { error: Err.NOT_FOUND, percent: 0, level: 0 };
        if (!d.device) return { error: Err.DEVICE_NOT_READY, percent: 0, level: 0 };
        const b = d.device.getBattery();
        return { error: Err.SUCCESS, percent: b.percent, level: b.level, valid: b.ok };
    }
    setMagnitudeUnit(deviceHandle, unit) {
        const d = this.devices.get(deviceHandle);
        if (!d) return Err.NOT_FOUND;
        if (d.device) d.device.setTemperatureUnit(unit);
        return Err.SUCCESS;
    }
    deviceError(deviceHandle) { const d = this.devices.get(deviceHandle); return d ? d.lastError || '' : ''; }

    ////////////////////////////////////////////////////////////////////// reading
    getAvailableData(channel) {
        const c = this.channels.get(channel);
        return c ? c.buffer.available : 0;
    }
    // Copies up to 'count' samples into out (Float32Array); returns the number copied.
    getData(channel, out, count) {
        const c = this.channels.get(channel);
        if (!c || !out) return 0;
        return c.buffer.get(out, count === undefined ? out.length : count);
    }
    // seconds of distance from the median stream (drift control diagnostics)
    getChannelDt(channel) {
        const c = this.channels.get(channel);
        return c ? this.driftControl.error(this.streamOf(c)) : 0;
    }

    ////////////////////////////////////////////////////////////////////// session control
    start() {
        if (this.state === SessionState.Started || this.state === SessionState.Resumed || this.state === SessionState.Paused) return Err.INVALID_OPERATION;
        this.resetGroupToken(GroupTPS);
        this.resetGroupToken(GroupWireless);
        this.flush();
        this.state = SessionState.Started;
        clearInterval(this.tickTimer);
        let last = tickMs();
        this.tickTimer = setInterval(() => {                 // TPS sync supervision
            const now = tickMs(), ms = now - last;
            last = now;
            for (const d of this.devices.values()) if (d.inUse && d.device && d.device.tick) d.device.tick(ms);
        }, 100);
        return Err.SUCCESS;
    }
    stop() {
        this.state = SessionState.Stopped;
        clearInterval(this.tickTimer);
        this.tickTimer = null;
        this.flush();
        return Err.SUCCESS;
    }
    pause() { this.state = SessionState.Paused; this.flush(); return Err.SUCCESS; }
    resume() { this.flush(); this.state = SessionState.Resumed; return Err.SUCCESS; }
    async release() {
        this.stop();
        this.state = SessionState.Idle;
        const old = [...this.devices.values()];
        this.devices = new Map();
        this.channels = new Map();
        this.reverse = new Map();
        this.wirelessProcessors = new Map();
        this.tpsConverter.removeAll();
        this.groupSync = [new Set(), new Set()];
        this.groupWasSynced = [true, true];
        this.driftControl.clear();
        this.driftSum.clear();
        this.driftCount.clear();
        await Promise.all(old.map(d => d.device ? d.device.close() : null));
        return Err.SUCCESS;
    }
    get running() { return this.state === SessionState.Started || this.state === SessionState.Resumed; }

    ////////////////////////////////////////////////////////////////////// sync groups
    groupOf(deviceHandle) {
        const d = this.devices.get(deviceHandle);
        return d && d.params.deviceType === DeviceType.Wireless ? GroupWireless : GroupTPS;
    }
    isGroupSynced(g) { return this.groupSync[g].size === 0; }
    resetGroupToken(g) {
        const s = new Set();
        for (const d of this.devices.values())
            if (d.inUse && d.device && this.groupOf(d.handle) === g && !d.device.isSyncReady()) s.add(d.handle);
        this.groupSync[g] = s;
        this.groupWasSynced[g] = s.size === 0;
    }
    post(handle, state) { setTimeout(() => this.onStateChange(handle, state), 0); }
    updateGroupSync(dev) {
        const h = dev.handle, d = this.devices.get(h);
        if (!d || !d.inUse) return;
        const g = this.groupOf(h), s = this.groupSync[g];
        if (dev.isSyncReady()) s.delete(h); else s.add(h);
        const synced = s.size === 0, wasSynced = this.groupWasSynced[g];
        const notify = this.state !== SessionState.Stopped && this.state !== SessionState.Idle;
        if (synced && !wasSynced) { if (notify) this.post(h, State.SYNC); this.flushGroup(g); }
        else if (!synced && wasSynced) { this.flushGroup(g); if (notify) this.post(h, State.SYNCLOST); }
        this.groupWasSynced[g] = synced;
    }
    // Clears one group's buffers and converters; wireless sensors are re-aligned to each other.
    flushGroup(g) {
        for (const c of this.channels.values()) {
            if (this.groupOf(c.deviceHandle) !== g) continue;
            c.buffer.reset();
            c.adjustedTime = 0;
            c.samples = 0;
            c.drift = 0;
        }
        if (g === GroupTPS) this.tpsConverter.reset();
        else {
            for (const p of this.wirelessProcessors.values()) p.reset();
            this.alignWirelessGroup();
        }
        this.tick1S = tickMs();
        this.driftControl.requestRebase(tickMs());
        this.driftSum.clear();
        this.driftCount.clear();
    }
    flush() { this.flushGroup(GroupTPS); this.flushGroup(GroupWireless); }
    // Sensors behind the newest one (device time of the newest sample) drop that much input.
    alignWirelessGroup() {
        const times = [];
        let newest = -Infinity;
        for (const d of this.devices.values()) {
            if (!d.inUse || !d.device || this.groupOf(d.handle) !== GroupWireless) continue;
            const p = this.wirelessProcessors.get(d.handle);
            const t = d.device.getLastSampleTime();
            if (!p || t === null) continue;
            newest = Math.max(newest, t);
            times.push([p, t]);
        }
        for (const [p, t] of times) {
            let delta = newest - t;
            if (delta > MAX_ALIGN_MS) delta = 0;           // not plausible: not aligned
            p.setAlignment(delta);
        }
    }
    connection(dev) {
        this.post(dev.handle, dev.isOpen() ? State.ONLINE : State.OFFLINE);
        const d = this.devices.get(dev.handle);
        if (!d || !d.inUse) return;                        // still being opened
        this.updateGroupSync(dev);
        this.flushGroup(this.groupOf(dev.handle));
    }

    ////////////////////////////////////////////////////////////////////// frames
    frameReceived(dev, frame) {
        const h = dev.handle, d = this.devices.get(h);
        if (!d || !d.inUse) return;
        d.lastFrameTick = tickMs();
        this.updateGroupSync(dev);
        const g = this.groupOf(h);
        if (!this.running || !this.isGroupSynced(g)) return;
        if (g === GroupTPS) { if (frame.error === FrameError.NoError) this.processTpsFrame(h, frame); }
        else this.processWirelessFrame(h, frame);
    }
    addData(ch, value) {
        const c = this.channels.get(ch);
        c.buffer.add(value);
        ++c.samples;
        c.adjustedTime = c.samples / c.sampleRate;
    }
    addBulk(ch, endValue, size) {
        const c = this.channels.get(ch);
        c.buffer.addBulk(endValue, size);
        c.samples += size;
        c.adjustedTime = c.samples / c.sampleRate;
    }
    processTpsFrame(h, frame) {
        const t = this.tpsConverter.push(h, frame), rev = this.reverse.get(h);
        const first = (...v) => { for (const x of v) if (!Number.isNaN(x)) return x; return NaN; };
        const put = (index, insert, values) => {
            const ch = rev.get(index);
            if (ch === undefined) return;
            this.addBulk(ch, first(...values), insert);
            for (const v of values) if (!Number.isNaN(v)) this.addData(ch, v);
        };
        put(0, t.insertBVP, [t.BVP]);
        put(1, t.insertSC, [t.SC1, t.SC2, t.SC3]);
        put(2, t.insertTEMP, [t.TEMP1, t.TEMP2, t.TEMP3]);
        put(3, t.insertACC, [t.X1, t.X2]);
        put(4, t.insertACC, [t.Y1, t.Y2]);
        put(5, t.insertACC, [t.Z1, t.Z2]);
        this.updateAdjustedTime();
    }
    processWirelessFrame(h, frame) {
        const p = this.wirelessProcessors.get(h);
        if (!p) return;
        const rev = this.reverse.get(h);
        p.process(frame, (ch, v) => {
            const c = rev.get(ch);
            if (c !== undefined) this.addData(c, v);
        });
        this.updateAdjustedTime();
    }

    ////////////////////////////////////////////////////////////////////// drift
    updateAdjustedTime() {
        this.sampleDrift();
        if (tickMs() - this.tick1S >= 1000) {
            this.updateDrift();
            this.tick1S = tickMs();
        }
    }
    // stream of a channel: TPS device, wireless data (0-1) or wireless motion (2-7)
    streamOf(c) {
        const motion = this.groupOf(c.deviceHandle) === GroupWireless && c.index >= 2;
        return c.deviceHandle * 2 + (motion ? 1 : 0);
    }
    streamPositions() {
        const pos = new Map(), rates = new Map();
        for (const c of this.channels.values()) {
            if (!c.sampleRate) continue;
            const s = this.streamOf(c);
            if (c.sampleRate > (rates.get(s) || 0)) { rates.set(s, c.sampleRate); pos.set(s, c.samples / c.sampleRate); }
        }
        return pos;
    }
    sampleDrift() {
        for (const [s, p] of this.streamPositions()) {
            this.driftSum.set(s, (this.driftSum.get(s) || 0) + p);
            this.driftCount.set(s, (this.driftCount.get(s) || 0) + 1);
        }
    }
    updateDrift() {
        const now = tickMs();
        const positions = new Map();
        for (const [s, sum] of this.driftSum) positions.set(s, sum / this.driftCount.get(s));
        this.driftSum.clear();
        this.driftCount.clear();
        if (!this.running || !this.isGroupSynced(GroupTPS) || !this.isGroupSynced(GroupWireless)) { this.driftControl.requestRebase(now); return; }
        for (const d of this.devices.values())
            if (d.inUse && now - d.lastFrameTick > DriftControl.STALE_MS) { this.driftControl.requestRebase(now); return; }
        if (positions.size === 0) return;
        this.driftControl.update(positions, now);
        for (const s of positions.keys()) {
            const device = Math.floor(s / 2), motion = (s % 2) === 1, k = this.driftControl.correction(s);
            if (this.groupOf(device) === GroupTPS) this.tpsConverter.setCorrection(device, k);
            else { const p = this.wirelessProcessors.get(device); if (p) p.setCorrection(motion, k); }
        }
    }
}
