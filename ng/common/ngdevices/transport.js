// transport.js - BLE link over Web Bluetooth (BLEComm in communicationInterface.h)
//
// One GATT operation at a time: Web Bluetooth rejects overlapping operations
// ("GATT operation already in progress"), so writes and notification changes are queued.
import { Err } from './constants.js?v=8';
import { Mutex, sleep } from './mutex.js?v=8';

export class BleTransport {
    // device: a BluetoothDevice (from requestDevice/getDevices, or the simulator)
    // profile: list of { service, notify, write, hasWrite } (GattProfile.TPS / .Wireless)
    constructor(device, profile) {
        this.device = device;
        this.profile = profile;
        this.notifyChar = null;
        this.writeChar = null;
        this.gattOps = new Mutex();
        this.onData = null;          // (Uint8Array) => void
        this.onConnection = null;    // (connected: boolean) => void
        this.rxEnabled = false;
        this.lastReported = null;
        this._onValue = (e) => {
            const v = e.target.value;
            if (!v || v.byteLength === 0) return;
            if (this.onData) this.onData(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
        };
        this._onDisconnect = () => this._report(false);
    }

    isConnected() { return !!(this.device.gatt && this.device.gatt.connected); }

    _report(connected) {
        if (this.lastReported === connected) return;      // duplicates ignored
        this.lastReported = connected;
        if (this.onConnection) this.onConnection(connected);
    }

    // Connects, finds the first matching GATT variant. Err.SUCCESS or an error code.
    async open(timeoutMs = 10000) {
        try {
            this.device.removeEventListener('gattserverdisconnected', this._onDisconnect);
            this.device.addEventListener('gattserverdisconnected', this._onDisconnect);
            const server = await withTimeout(this.device.gatt.connect(), timeoutMs);
            if (!server) throw new Error('connect timeout');
            for (const v of this.profile) {
                let service;
                try { service = await server.getPrimaryService(v.service); } catch { continue; }
                try {
                    const notify = await service.getCharacteristic(v.notify);
                    const write = v.hasWrite ? await service.getCharacteristic(v.write) : null;
                    this._detachNotify();
                    this.notifyChar = notify;
                    this.writeChar = write;
                    this.notifyChar.addEventListener('characteristicvaluechanged', this._onValue);
                    this._report(true);
                    return Err.SUCCESS;
                } catch { /* characteristics incomplete: next variant */ }
            }
            await this.close();
            return Err.DEVICE_NOT_READY;
        } catch (e) {
            await this.close();
            return Err.DEVICE_NOT_READY;
        }
    }

    // Notifications on/off (CCCD write). True on success.
    async enableRx(enable) {
        if (!this.notifyChar || !this.isConnected()) { this.rxEnabled = false; return false; }
        try {
            await this.gattOps.run(() => enable ? this.notifyChar.startNotifications() : this.notifyChar.stopNotifications());
            this.rxEnabled = enable;
            return true;
        } catch {
            if (enable) this.rxEnabled = false;
            return false;
        }
    }

    // Writes bytes to the write characteristic. waitForResult=false: queued, not awaited.
    async write(bytes, waitForResult = true) {
        if (!bytes || bytes.length === 0) return Err.OUT_OF_RANGE;
        const ch = this.writeChar;
        if (!ch || !this.isConnected()) return Err.DEVICE_NOT_READY;
        const op = this.gattOps.run(() => {
            const p = ch.properties || {};
            if (p.write || !p.writeWithoutResponse) return ch.writeValueWithResponse ? ch.writeValueWithResponse(bytes) : ch.writeValue(bytes);
            return ch.writeValueWithoutResponse(bytes);
        });
        if (!waitForResult) { op.catch(() => { }); return Err.SUCCESS; }
        try { await op; return Err.SUCCESS; }
        catch { return Err.DEVICE_NOT_READY; }
    }

    _detachNotify() {
        if (this.notifyChar) this.notifyChar.removeEventListener('characteristicvaluechanged', this._onValue);
    }

    async close() {
        this._detachNotify();
        this.notifyChar = null;
        this.writeChar = null;
        this.rxEnabled = false;
        this.device.removeEventListener('gattserverdisconnected', this._onDisconnect);
        try { if (this.device.gatt && this.device.gatt.connected) this.device.gatt.disconnect(); } catch { }
        this.lastReported = null;
        return Err.SUCCESS;
    }
}

export function withTimeout(promise, ms) {
    return Promise.race([promise, sleep(ms).then(() => null)]);
}
