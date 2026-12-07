// tps/rateConverter.js - TPS rates to session rates (TPSChannelRateConverter.h)
//   BVP 300 -> 256, SC/Temp 15 -> x3 interpolated 45 -> 32, Acc 75 -> x2 interpolated 150 -> 80
import { FieldFlag } from './protocol.js?v=8';

class Interpolate {
    constructor(factor) { this.factor = factor; this.arr = new Float64Array(factor); this.first = true; this.last = 0; }
    reset() { this.first = true; }
    push(val) {
        if (this.first) { this.last = val; this.first = false; }
        const n = this.factor;
        this.arr[n - 1] = val;
        const delta = (val - this.last) / n;
        this.last = val;
        for (let i = n - 2; i >= 0; --i) this.arr[i] = this.arr[i + 1] - delta;
        return this.arr;
    }
}

class DownSampling {
    constructor(from, to) { this.nominal = to / from; this.factor = this.nominal; this.reset(); }
    reset() { this.count = 0; this.prevCount = 0; }
    // drift correction (DriftControl): c > 0 keeps slightly fewer samples; survives reset
    setCorrection(c) { this.factor = this.nominal * (1.0 - c); }
    pushMany(qty) {
        this.count += this.factor * qty;
        let result = 0;
        if (Math.trunc(this.count) !== this.prevCount) {
            result = Math.trunc(this.count - this.prevCount);
            this.prevCount = Math.trunc(this.count);
        }
        return result;
    }
    push() {
        this.count += this.factor;
        if (Math.trunc(this.count) === this.prevCount) return false;
        this.prevCount = Math.trunc(this.count);
        return true;
    }
}

export const TPS_RATES = Object.freeze({ BVP: 256, SC: 32, TEMP: 32, ACC: 80 });

function nanFrame() {
    return {
        BVP: NaN, SC1: NaN, SC2: NaN, SC3: NaN, TEMP1: NaN, TEMP2: NaN, TEMP3: NaN,
        X1: NaN, X2: NaN, Y1: NaN, Y2: NaN, Z1: NaN, Z2: NaN,
        insertBVP: 0, insertSC: 0, insertTEMP: 0, insertACC: 0,
    };
}

export class TpsRateConverter {
    constructor() { this.devices = new Map(); }
    addDevice(handle) {
        this.devices.set(handle, {
            BVPDown: new DownSampling(300, 256),
            SCUp: new Interpolate(3), SCDown: new DownSampling(45, 32),
            TempUp: new Interpolate(3), TempDown: new DownSampling(45, 32),
            XUp: new Interpolate(2), YUp: new Interpolate(2), ZUp: new Interpolate(2),
            AccDown: new DownSampling(150, 80),
        });
    }
    removeAll() { this.devices.clear(); }
    setCorrection(handle, c) {
        const d = this.devices.get(handle);
        if (!d) return;
        d.BVPDown.setCorrection(c); d.SCDown.setCorrection(c); d.TempDown.setCorrection(c); d.AccDown.setCorrection(c);
    }
    reset() {
        for (const d of this.devices.values())
            for (const k of Object.keys(d)) d[k].reset();
    }
    push(handle, frame) {
        const r = nanFrame();
        const d = this.devices.get(handle);
        if (!d) return r;
        if (frame.BVPInserts > 0) r.insertBVP = d.BVPDown.pushMany(frame.BVPInserts);
        if (frame.ScInserts > 0) r.insertSC = d.SCDown.pushMany(frame.ScInserts * 3);
        if (frame.TempInserts > 0) r.insertTEMP = d.TempDown.pushMany(frame.TempInserts * 3);
        if (frame.AccInserts > 0) r.insertACC = d.AccDown.pushMany(frame.AccInserts * 2);
        if (d.BVPDown.push()) r.BVP = frame.BVP;
        if (frame.fieldFlag === FieldFlag.SC) {
            const a = d.SCUp.push(frame.SC);
            if (d.SCDown.push()) r.SC1 = a[0];
            if (d.SCDown.push()) r.SC2 = a[1];
            if (d.SCDown.push()) r.SC3 = a[2];
        }
        if (frame.fieldFlag === FieldFlag.Temperature) {
            const a = d.TempUp.push(frame.Temperature);
            if (d.TempDown.push()) r.TEMP1 = a[0];
            if (d.TempDown.push()) r.TEMP2 = a[1];
            if (d.TempDown.push()) r.TEMP3 = a[2];
        }
        if (frame.fieldFlag === FieldFlag.Accelerometer) {
            const x = d.XUp.push(frame.AccX), y = d.YUp.push(frame.AccY), z = d.ZUp.push(frame.AccZ);
            if (d.AccDown.push()) { r.X1 = x[0]; r.Y1 = y[0]; r.Z1 = z[0]; }
            if (d.AccDown.push()) { r.X2 = x[1]; r.Y2 = y[1]; r.Z2 = z[1]; }
        }
        return r;
    }
}
