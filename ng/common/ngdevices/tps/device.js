// tps/device.js - TPS device (TPSDevice.h): notifications only, no commands.
// Sync: the protocol reports sync when the encryption seed is found; 600 ms without a good
// frame while synced = sync lost. A dropped link is reconnected every 2 s.
import { Err, DeviceType, GattProfile } from '../constants.js?v=8';
import { BleTransport } from '../transport.js?v=8';
import { TpsProtocol, FrameError, newTpsFrame } from './protocol.js?v=8';
import { sleep } from '../mutex.js?v=8';

const SYNC_TIMEOUT_MS = 600;
const RECONNECT_MS = 2000;

export class TpsDevice {
    // params: device parameters; onFrame(device, frame); onConnection(device)
    constructor(params, handle, onFrame, onConnection) {
        this.params = params;
        this.handle = handle;
        this.onFrame = onFrame;
        this.onConnectionCb = onConnection;
        this.type = DeviceType.TPS;
        this.transport = new BleTransport(params.bluetoothDevice, GattProfile.TPS);
        this.protocol = new TpsProtocol(params);
        this.streaming = false;
        this.syncReady = false;
        this.timeOutCount = 0;
        this.closed = false;
        this.reconnecting = false;
        this.syncWaiters = [];
        this.transport.onData = (b) => this.onRead(b);
        this.transport.onConnection = (c) => this.onLink(c);
    }
    isSyncReady() { return this.syncReady; }
    isOpen() { return this.transport.isConnected(); }
    setTemperatureUnit(u) { this.protocol.setTemperatureUnit(u); }
    getBattery() { return { ok: true, level: this.params.BatteryLevel || 0, percent: this.params.BatteryCharge || 0 }; }

    async open() {
        this.closed = false;
        if (this.transport.isConnected()) return Err.SUCCESS;
        return this.transport.open();
    }
    // Starts streaming and waits up to 8 s for sync (LargeTest)
    async largeTest(keepStreaming) {
        if (!this.transport.isConnected()) return Err.DEVICE_NOT_READY;
        if (!this.streaming) this.syncReady = false;
        await this.startStreaming();
        const ok = this.syncReady || await new Promise(res => {
            const t = setTimeout(() => res(false), 8000);
            this.syncWaiters.push(() => { clearTimeout(t); res(true); });
        });
        if (!keepStreaming) await this.stopStreaming();
        return ok ? Err.SUCCESS : Err.OPERATION_TIMEOUT;
    }
    async startStreaming() {
        if (!this.transport.isConnected()) return Err.DEVICE_NOT_READY;
        if (this.streaming) return Err.SUCCESS;
        this.protocol.start();
        this.streaming = true;
        if (!await this.transport.enableRx(true)) {
            this.protocol.stop();
            this.streaming = false;
            return Err.DEVICE_NOT_READY;
        }
        return Err.SUCCESS;
    }
    async stopStreaming() {
        this.protocol.stop();
        this.streaming = false;
        await this.transport.enableRx(false);
        return this.transport.isConnected() ? Err.SUCCESS : Err.DEVICE_NOT_READY;
    }
    async close() {
        this.closed = true;
        if (this.streaming) await this.stopStreaming();
        await this.transport.close();
        return Err.SUCCESS;
    }

    // Called every 100 ms by the session while it runs.
    tick(ms) {
        this.timeOutCount += ms;
        if (this.timeOutCount >= SYNC_TIMEOUT_MS && this.syncReady) {
            this.protocol.resetSync();
            const lost = newTpsFrame();
            lost.error = FrameError.LostSync;
            this.syncReady = false;
            this.timeOutCount = 0;
            this.onFrame(this, lost);
        }
    }

    onRead(bytes) {
        if (!this.streaming) return;
        this.protocol.push(bytes);
        for (const f of this.protocol.takeFrames()) {
            if (f.error === FrameError.NoError) {
                if (f.sync) this.syncReady = true;
                this.timeOutCount = 0;
            }
            if (f.error === FrameError.LostSync || f.error === FrameError.WaitingSync) this.syncReady = false;
            if (f.error === FrameError.NoError && f.sync) { const w = this.syncWaiters; this.syncWaiters = []; w.forEach(fn => fn()); }
            this.onFrame(this, f);
        }
    }

    // Link up/down: report, then restart or stop the stream; reconnect while down.
    async onLink(connected) {
        if (this.closed) return;
        this.onConnectionCb(this);
        if (connected) {
            if (this.wasConnected) { await this.stopStreaming(); }
            await this.startStreaming();
        } else {
            this.protocol.stop();          // syncReady stays: the 600 ms timeout reports SYNCLOST (as the DLL)
            this.streaming = false;
            this.reconnectLoop();
        }
        this.wasConnected = connected;
    }
    async reconnectLoop() {
        if (this.reconnecting) return;
        this.reconnecting = true;
        while (!this.closed && !this.transport.isConnected()) {
            await sleep(RECONNECT_MS);
            if (this.closed) break;
            await this.transport.open();      // reports "connected" through onLink on success
        }
        this.reconnecting = false;
    }
}
