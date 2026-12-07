// wireless/device.js - wireless sensor (EMG / EKG / EEG) on the BLE transport (WirelessDevice.h)
//
// Link: connect -> notifications on -> handshake (ConnectionReady with the API key, getSysInfo,
// GetDeviceInfo, reverse time sync) -> up. While up: keep-alive every second and silence
// supervision; a lost link is reopened every 2 s and the stream restarted.
// Commands wait for the reply with the same index; one command at a time.
import { Err, DeviceType, GattProfile, tickMs } from '../constants.js?v=8';
import { BleTransport } from '../transport.js?v=8';
import { Mutex, sleep } from '../mutex.js?v=8';
import * as D from './defs.js?v=8';
import { WirelessProtocol, encodeCommand, encodeEventAck, parseStreamConfig, parseSysInfo, sampleRate, channelA, channelB, hex } from './protocol.js?v=8';
import { linkProfile } from '../config.js?v=8';

const LinkState = { Closed: 0, Opening: 1, Up: 2, Recovering: 3 };

export class WirelessDevice {
    constructor(params, handle, onFrame, onConnection) {
        this.params = params;
        this.handle = handle;
        this.onFrame = onFrame;
        this.onConnectionCb = onConnection;
        this.type = DeviceType.Wireless;
        this.transport = new BleTransport(params.bluetoothDevice, GattProfile.Wireless);
        this.protocol = new WirelessProtocol();
        this.linkOps = new Mutex();         // one link operation at a time
        this.commands = new Mutex();        // one command waiting for its reply at a time
        this.linkState = LinkState.Closed;
        this.streaming = false;
        this.wantStreaming = false;
        this.syncReady = false;
        this.mode = D.WMode.Unknown;
        this.streamCfg = { valid: false };
        this.nextIndex = 0;
        this.pending = null;                // { index, resolve }
        this.battery = { valid: false, mv: 0, percent: 0 };
        this.lastSampleTimeMs = 0;
        this.lastSampleTimeValid = false;
        this.syncWaiters = [];
        this.aborting = false;
        this.resetLinkState();
        this.transport.onData = (b) => this.onRead(b);
        this.transport.onConnection = () => this.onLinkEvent();
        this.supervisor = setInterval(() => this.supervise(), 100);
    }
    isSyncReady() { return this.syncReady; }
    isOpen() { return this.linkState === LinkState.Up && this.transport.isConnected(); }
    getMode() { return this.mode; }
    setTemperatureUnit() { }
    getBattery() { return { ok: this.battery.valid, level: this.battery.mv, percent: this.battery.percent }; }
    getLastSampleTime() { return this.lastSampleTimeValid ? this.lastSampleTimeMs : null; }

    async open() {
        return this.linkOps.run(async () => {
            if (this.linkState === LinkState.Up) return Err.SUCCESS;
            this.apiKey = linkProfile();
            if (!this.apiKey) return Err.DEVICE_NOT_READY;
            this.aborting = false;
            if (!await this.openLinkAndHandshake()) { this.linkState = LinkState.Closed; return Err.DEVICE_NOT_READY; }
            this.linkState = LinkState.Up;
            this.report();
            return Err.SUCCESS;
        });
    }
    async close() {
        clearInterval(this.supervisor);
        this.aborting = true;                       // cut short a reconnect / handshake in progress
        if (this.pending) this.pending.resolve(null);
        return this.linkOps.run(async () => {
            this.aborting = false;                  // the polite Stream 0 / Disconnect may still go out
            this.wantStreaming = false;
            const wasUp = this.linkState === LinkState.Up;
            this.linkState = LinkState.Closed;
            await this.closeLink(wasUp);
            this.aborting = true;
            return Err.SUCCESS;
        });
    }
    async startStreaming() {
        return this.linkOps.run(async () => {
            if (this.linkState !== LinkState.Up) return Err.DEVICE_NOT_READY;
            if (this.streaming) return Err.SUCCESS;
            const ok = await this.startStreamInternal();
            this.wantStreaming = ok;
            return ok ? Err.SUCCESS : Err.DEVICE_NOT_READY;
        });
    }
    async stopStreaming() {
        return this.linkOps.run(async () => {
            this.wantStreaming = false;
            if (this.streaming) await this.stopStreamInternal();
            return Err.SUCCESS;
        });
    }
    // Starts the stream and waits up to 8 s for the first data packet.
    async largeTest(keepStreaming) {
        if (this.linkState !== LinkState.Up) return Err.DEVICE_NOT_READY;
        if (await this.startStreaming() !== Err.SUCCESS) return Err.OPERATION_TIMEOUT;
        const ok = this.syncReady || await new Promise(res => {
            const t = setTimeout(() => res(false), 8000);
            this.syncWaiters.push(() => { clearTimeout(t); res(true); });
        });
        if (!keepStreaming) await this.stopStreaming();
        return ok ? Err.SUCCESS : Err.OPERATION_TIMEOUT;
    }

    ////////////////////////////////////////////////////////////////////// link (linkOps held)
    async openLinkAndHandshake() {
        this.linkState = LinkState.Opening;
        this.streaming = false;
        this.syncReady = false;
        this.protocol.start();
        this.lastSampleTimeValid = false;
        if (await this.transport.open() !== Err.SUCCESS) { await this.closeLink(false); return false; }
        if (!await this.transport.enableRx(true)) { await this.closeLink(false); return false; }
        if (!await this.handshake()) { await this.closeLink(this.transport.isConnected()); return false; }
        return true;
    }
    async closeLink(politely) {
        if (politely && this.transport.isConnected()) {
            if (this.streaming) await this.command('Stream', '0', 1000);
            await this.command('Disconnect', '', 1000);
        }
        this.streaming = false;
        this.syncReady = false;
        this.protocol.stop();
        await this.transport.close();
    }
    resetLinkState() {
        this.reverseSynced = false;
        this.timeError = 0n;
        this.revSyncToken = 0xFF;
        this.charging = false;
        this.keepAliveFailures = 0;
        this.lastRxMs = tickMs();
    }
    async retry(times, step) {
        for (let i = 0; i < times && !this.aborting; ++i) {
            if (await step()) return true;
            await sleep(200);
        }
        return false;
    }
    // API key, sys info, device info, reverse time sync (order of the reference implementation)
    async handshake() {
        this.resetLinkState();
        let r;
        if (!await this.retry(5, async () => (r = await this.command('ConnectionReady', this.apiKey, 5000)) && r.result === 0)) {
            this.lastError = 'ConnectionReady rejected (wrong API key?)';
            return false;
        }
        if (!await this.retry(5, async () => {
            r = await this.command('getSysInfo', '', 2000);
            if (!r || r.fields.length < 3 + 6) return false;
            this.applySysInfo(r.fields, r.hostRxMs);
            return true;
        })) { this.lastError = 'getSysInfo failed'; return false; }
        if (!await this.retry(5, async () => (r = await this.command('GetDeviceInfo', '', 1000)) && r.fields.length >= 3 + 6)) {
            this.lastError = 'GetDeviceInfo failed';
            return false;
        }
        const deadline = tickMs() + D.SYNC_TIMEOUT_MS;
        while (!this.reverseSynced && tickMs() < deadline && !this.aborting) {
            if (!this.transport.isConnected()) { this.lastError = 'link dropped during time sync'; return false; }
            r = await this.command('getSysInfo', this.sysInfoSyncArgs(), 1000);
            if (r) this.applySysInfo(r.fields, r.hostRxMs);
            if (!this.reverseSynced) await sleep(300);
        }
        if (!this.reverseSynced) { this.lastError = 'time sync not reported in time'; return false; }
        this.lastRxMs = tickMs();
        this.nextKeepAliveMs = this.lastRxMs + 1000;
        this.keepAliveFailures = 0;
        return true;
    }
    async startStreamInternal() {
        this.protocol.stopStream();
        this.syncReady = false;
        const args = [D.SM.KEEP_PREV_CONFIG, hex(D.TX_BUFFER_SIZE), D.LOOP_DELAY, D.RMS_DIVIDER, D.RMS_WINDOW, D.FW_NOTCH_FREQ, D.FW_HIGHPASS_FREQ].join(',');
        let r = null;
        for (let i = 0; i < 10 && !r && !this.aborting; ++i) {
            r = await this.command('ConfigStream', args, 5000);
            if (!r) await sleep(500);
        }
        const cfg = r ? parseStreamConfig(r.fields) : { valid: false };
        if (!cfg.valid) { this.lastError = 'ConfigStream failed'; return false; }
        const detected = detectMode(cfg);
        if (detected === D.WMode.Unknown) { this.lastError = 'stream configuration is not EMG, EKG or EEG'; return false; }
        this.mode = detected;
        this.streamCfg = cfg;
        this.lastSampleTimeValid = false;
        this.protocol.startStream(cfg);           // accept before "Stream": first packets can beat its reply
        const modeArg = D.SM.ENABLED | D.SM.REAL_SAMPLE | D.SM.NORMAL_SPEED | (D.IGNORE_CHARGER ? D.SM.IGNORE_CHARGER : 0);
        let ok = false;
        for (let i = 0; i < 2 && !ok && !this.aborting; ++i) {
            r = await this.command('Stream', String(modeArg), 1000);
            ok = !!r && r.result === 0;
        }
        if (!ok) { this.protocol.stopStream(); this.lastError = 'Stream start rejected'; return false; }
        this.streaming = true;
        this.streamStartMs = tickMs();
        this.lastRxMs = this.streamStartMs;
        return true;
    }
    async stopStreamInternal() {
        this.protocol.stopStream();
        this.syncReady = false;
        await this.command('Stream', '0', 1000);
        this.streaming = false;
    }

    ////////////////////////////////////////////////////////////////////// commands
    // Sends a command and waits for the reply with the same index (null on timeout).
    command(name, args, timeoutMs) {
        return this.commands.run(async () => {
            this.nextIndex = (this.nextIndex + 1) & 0xFF;
            const index = this.nextIndex;
            const reply = new Promise(resolve => { this.pending = { index, resolve }; });
            if (await this.transport.write(encodeCommand(name, index, args), true) !== Err.SUCCESS) { this.pending = null; return null; }
            const t = setTimeout(() => this.pending && this.pending.resolve(null), Math.max(timeoutMs, 1000));
            const r = await reply;
            clearTimeout(t);
            this.pending = null;
            return r;
        });
    }
    sysInfoSyncArgs() {
        const token = hex(this.revSyncToken & 0xFF, 2);
        if (this.streaming) return `1,${token},04`;
        return `0,${BigInt.asUintN(64, BigInt(this.timeError)).toString(16).toUpperCase().padStart(16, '0')},${token},04`;
    }
    async keepAlive() {
        const r = await this.command('getSysInfo', this.sysInfoSyncArgs(), 1000);
        if (!r) { ++this.keepAliveFailures; return; }
        this.keepAliveFailures = 0;
        this.applySysInfo(r.fields, r.hostRxMs);
    }
    applySysInfo(fields, hostRxMs) {
        const s = parseSysInfo(fields, hostRxMs);
        if (!s.valid) return;
        this.charging = s.charging;
        if (s.batteryValid) this.setBattery(s.batteryRaw);
        if (s.timeErrorValid) this.timeError = s.timeError;
        this.revSyncToken = s.revSyncToken;
        this.reverseSynced = s.reverseSynced;
    }
    setBattery(raw) {
        const mv = D.batteryMilliVolts(raw);
        const pct = Math.min(100, Math.max(1, (mv - D.MIN_BATTERY_MV) / (D.MAX_BATTERY_MV - D.MIN_BATTERY_MV) * 100));
        this.battery = { valid: true, mv, percent: pct };
    }

    ////////////////////////////////////////////////////////////////////// supervision
    onLinkEvent() { this.linkEventPending = true; }
    report() { this.onConnectionCb(this); }
    // Every 100 ms: link events, keep-alive and silence check while up, reconnect while recovering.
    async supervise() {
        if (this.linkOps.locked) return;               // a link operation is running
        await this.linkOps.run(async () => {
            const now = tickMs();
            if (this.linkEventPending) {
                this.linkEventPending = false;
                const connected = this.transport.isConnected();
                if (this.linkState === LinkState.Up && !connected) { await this.linkLost('Bluetooth link dropped'); return; }
                if (this.linkState === LinkState.Recovering && connected) this.nextReopenMs = now;
            }
            if (this.linkState === LinkState.Up) {
                const silence = now - this.lastRxMs;
                const limit = this.streaming ? ((now - this.streamStartMs < 5000) ? 3000 : 2000) : 3500;
                if (!this.transport.isConnected()) await this.linkLost('Bluetooth link dropped');
                else if (silence > limit || this.keepAliveFailures >= 3) await this.linkLost('device stopped answering');
                else if (now >= this.nextKeepAliveMs) {
                    await this.keepAlive();
                    this.nextKeepAliveMs = tickMs() + (this.reverseSynced ? 1000 : 300);
                }
            }
            else if (this.linkState === LinkState.Recovering && now >= this.nextReopenMs) {
                let ok = await this.openLinkAndHandshake();
                if (ok && this.wantStreaming) {
                    ok = await this.startStreamInternal();
                    if (!ok) await this.closeLink(true);
                }
                if (ok) { this.linkState = LinkState.Up; this.report(); }
                else { this.linkState = LinkState.Recovering; this.nextReopenMs = tickMs() + D.REOPEN_INTERVAL_MS; }
            }
        });
    }
    async linkLost(reason) {
        this.lastError = reason;
        await this.closeLink(false);
        this.linkState = LinkState.Recovering;
        this.nextReopenMs = tickMs() + 1000;
        this.report();                                  // OFFLINE
    }

    ////////////////////////////////////////////////////////////////////// receive
    onRead(bytes) {
        this.lastRxMs = tickMs();
        this.protocol.push(bytes);
        let firstData = false;
        const frames = this.protocol.takeFrames();
        for (const f of frames) if (this.updateState(f)) firstData = true;
        if (firstData) { const w = this.syncWaiters; this.syncWaiters = []; w.forEach(fn => fn()); }
        for (const f of frames) this.deliver(f);
    }
    // true = first data of the stream
    updateState(f) {
        switch (f.kind) {
            case 'data': {
                const rate = sampleRate(this.streamCfg);
                const n = Math.max(f.channelA.length, f.channelB.length);
                if (rate > 0 && n > 0) {
                    if (f.isFrameStart) { this.lastSampleTimeMs = f.deviceTimestamp + (n - 1) * 1000 / rate; this.lastSampleTimeValid = true; }
                    else if (this.lastSampleTimeValid) this.lastSampleTimeMs += (f.lostSamples + n) * 1000 / rate;
                }
                if (!this.syncReady) { this.syncReady = true; return true; }
                return false;
            }
            case 'status': this.setBattery(f.batteryRaw); return false;
            case 'event': if (f.isSysTick) this.applySysInfo(f.fields, f.hostRxMs); return false;
            default: return false;
        }
    }
    deliver(f) {
        switch (f.kind) {
            case 'reply':
                if (this.pending && f.index === this.pending.index) this.pending.resolve(f);
                break;
            case 'event':
                if (f.needsAck) this.transport.write(encodeEventAck(f), false);
                break;
            case 'data':
            case 'motion':
                this.onFrame(this, f);
                break;
        }
    }
}

function detectMode(c) {
    const rate = sampleRate(c);
    if (rate === D.RATE_EMG) return D.WMode.EMG;
    if (rate === D.RATE_EXG) return (channelA(c) && channelB(c)) ? D.WMode.EKG : D.WMode.EEG;
    return D.WMode.Unknown;
}
