// tps/protocol.js - TPS streaming protocol (TPSProtocol.h, TPSSynchro.h, TPSPhysical.h)
//
// 8-byte frames (protocol V8), each starting with 0:
//   [0]=0 [1]=BVP low [2]=BVP high [3]=RR low [4]=RR high [5]=RR index [6]=frame counter [7]=checksum
// BVP and some round-robin fields are encrypted with an LFSR; the seed arrives in two RR fields
// and sync is reached on the second seed pair. Lost frames are counted from the frame counter
// and reported as "inserts" so the session can fill the gaps.
import { Units } from '../constants.js?v=8';

export const FrameError = Object.freeze({ NoError: 0, CheckSumError: 1, WaitingSync: 2, LostSync: 3, InvalidData: 4 });
export const FieldFlag = Object.freeze({ None: 0, Temperature: 1, SC: 2, Accelerometer: 3, Battery: 4, BVPBias: 5, BVP: 6 });

export const RR = Object.freeze({
    RR_MOD_VALID: 0, NFR: 1, SC: 2, TEMP: 3, APP_FLAGS: 4, REV: 5, PROT: 6, CONFIG: 7, FRAME_COUNT: 8,
    ENC_INDEX: 9, ENC_SEED1: 10, ENC_SEED2: 11, EMPTY: 12, RAW_SC: 13, RAW_TEMP: 14, NFRD: 15,
    BATT_LEVEL: 16, ACC_DATA1: 17, ACC_DATA2: 18, CPU_USAGE_CNT: 19, STACK_REMAINING_CNT: 20,
    ENCODER_ID: 21, GROUP_ID: 22, SN1: 23, SN2: 24, SN3: 25, SN4: 26, BVP_BIAS: 27, RAW_BATT_LEVEL: 28, LD_CNT: 29,
});

// Encryption polynomial and initial seed per key index (staticInits.cpp)
export const TPS_KEYS = new Map([
    [0, 0], [1, 0x2D407400], [2, 0x189ACFE6], [3, 0x0F70D2A5], [10, 0x16211F2F], [1000, 0x119FC712],
    [1001, 0x1c0257c0], [1002, 0x0177143a], [2000, 0x16197dec], [3000, 0x03df397d]]);

const TPS_MAX_BATTERY_LEVEL = 4.2, TPS_MIN_BATTERY_LEVEL = 3.6;
const TC3 = 1.4406955083E-09, TC2 = -9.2508231564E-06, TC1 = 4.1135423621E-02, TC0 = -4.2001626322E+01;
const ADC_FULLSCALE = 19800 / 4.0;
const SC_RREF = 301.0e3, SC_RSER = 36.5e3;
const SC_REF_COND = 1.0 / SC_RREF;
const SC_RSER_ADJ = (SC_RREF + SC_RSER) / SC_RREF - 1.0;
const f32 = Math.fround;
const int16 = (v) => (v << 16) >> 16;
const u8 = (v) => v & 0xFF;

////////////////////////////////////////////////////////////////////////////// LFSR
const LFSR_SHIFTS = 3;
export function nextSeed(seed, poly) {
    for (let i = 0; i < LFSR_SHIFTS; i++) {
        if (seed & 0x80000000) seed = ((((seed ^ poly) >>> 0) << 1) | 1) >>> 0;
        else seed = (seed << 1) >>> 0;
    }
    return seed;
}

////////////////////////////////////////////////////////////////////////////// physical conversion
export function decodeXYZ(data1, data2) {
    const acc = ((data1 << 16) | data2) >>> 0;
    const axis = (low, bit9, bit8) => {
        let hi = 0;
        if (acc & bit9) hi |= 0x200;
        if (acc & bit8) hi |= 0x100;
        return ((low | hi) << 22) >> 22;              // sign extend 10 bits
    };
    return {
        z: axis((acc >>> 8) & 0xFF, 0x20, 0x10),
        y: axis((acc >>> 16) & 0xFF, 0x08, 0x04),
        x: axis(acc >>> 24, 0x02, 0x01),
    };
}
export function sc2Physical(counts) {
    if (counts === 0) return 0;
    const c = int16(counts);
    const ret = f32(SC_REF_COND / ((ADC_FULLSCALE - c) / c - SC_RSER_ADJ) * 1000000);
    return ret < 0 ? 0 : ret;
}
export function temperature2Physical(counts) {
    const c = f32(counts), rt2 = f32(c * c);
    return f32(f32(TC3) * rt2 * c + f32(TC2) * rt2 + f32(TC1) * c + f32(TC0));
}

////////////////////////////////////////////////////////////////////////////// synchro (seed, serial)
class Synchro {
    constructor() { this.poly = 0; this.seed = 0; this.serial = new Array(8).fill(' '); this.reset(); }
    reset() {
        this.frameCount = 0;
        this.prevRR = RR.EMPTY;
        this.prevSeed = 0;
        this.seedFound = 0;
        this.indexFound = false;
        this.batteryFound = false;
        this.expFC = 0;
    }
    decrypt(value) {
        const out = (value ^ (this.seed & 0xFFFF)) & 0xFFFF;
        this.seed = nextSeed(this.seed, this.poly);
        return out;
    }
    advance(steps) { for (let i = 0; i < steps; ++i) this.seed = nextSeed(this.seed, this.poly); }
    countFrame() { ++this.frameCount; }
    // returns true when sync is reached with this frame
    sync(frame) {
        let reached = false;
        ++this.frameCount;
        if (this.seedFound === 1) {
            if (frame.FC !== this.expFC) { this.seedFound = 0; this.batteryFound = false; }
            this.expFC = u8(frame.FC + 1);
        }
        if (this.prevRR === RR.ENC_SEED1 && frame.field2RRField === RR.ENC_SEED2) {
            this.seed = ((this.prevSeed << 16) | frame.field2Value) >>> 0;
            this.seedFound++;
            this.seed = nextSeed(this.seed, this.poly);
            this.expFC = u8(frame.FC + 1);
            if (this.seedFound === 2) { frame.sync = 1; reached = true; }
        }
        if (frame.field2RRField === RR.FRAME_COUNT) this.frameCount = frame.field2Value;
        if (frame.field2RRField === RR.BATT_LEVEL && this.seedFound === 1) this.batteryFound = true;
        if (frame.field2RRField === RR.ENC_INDEX && !this.indexFound) {
            this.poly = TPS_KEYS.has(frame.field2Value) ? TPS_KEYS.get(frame.field2Value) : 0;
            this.indexFound = true;
        }
        if (frame.field2RRField === RR.ENC_SEED1) this.prevSeed = frame.field2Value;
        const sn = (i) => { this.serial[i + 1] = String.fromCharCode(frame.field2Value & 0xFF); this.serial[i] = String.fromCharCode(frame.field2Value >> 8); };
        if (frame.field2RRField === RR.SN1) sn(0);
        if (frame.field2RRField === RR.SN2) sn(2);
        if (frame.field2RRField === RR.SN3) sn(4);
        if (frame.field2RRField === RR.SN4) sn(6);
        this.prevRR = frame.field2RRField;
        return reached;
    }
    serialNumber() { return this.serial.join('').replace(/\0/g, '').trim(); }
}

////////////////////////////////////////////////////////////////////////////// frame
export function newTpsFrame() {
    return {
        error: FrameError.NoError, sync: 0, fieldFlag: FieldFlag.None,
        BVPValue: 0, field2Value: 0, field2RRField: 0, FC: 0,
        BVP: 0, SC: 0, Temperature: 0, AccX: 0, AccY: 0, AccZ: 0, AccXValue: 0, AccYValue: 0, AccZValue: 0,
        BatteryLevel: 0, BatteryCharge: 0, BVPBias: 0,
        BVPInserts: 0, BVPBIASInserts: 0, TempInserts: 0, AccInserts: 0, ScInserts: 0,
    };
}

const FRAME_RATE = 300;
const TEMPERATURE_PERIOD = FRAME_RATE / 15, SC_PERIOD = FRAME_RATE / 15, ACC_PERIOD = FRAME_RATE / 75, BVPBIAS_PERIOD = FRAME_RATE / 5;
const TRACK = { BVP: 0, BVPBIAS: 1, TEMPERATURE: 2, SC: 3, ACC1: 4, ACC2: 5 };
const FRAME_SIZE = 8, BVPL = 1, BVPM = 2, RRL = 3, RRM = 4, RRINDEX = 5, FCL = 6, CS = 7;
const MAX_RX = 1 << 16;

export class TpsProtocol {
    // info: the device parameters (SerialNumber, BatteryLevel, BatteryCharge are updated)
    constructor(info) {
        this.info = info;
        this.synchro = new Synchro();
        this.temperatureUnit = Units.Celsius;
        this.rx = new Uint8Array(MAX_RX);
        this.rxLen = 0;
        this.queue = [];
        this.running = false;
        this.marks = new Uint8Array(6);
        this.reset();
    }
    setTemperatureUnit(u) { this.temperatureUnit = u; }

    reset() {
        this.rxLen = 0;
        this.orphans = 0;
        this.orphanFound = false;
        this.lastTemperature = -1;
        this.syncReady = false;
        this.expectedFC = 0;
        this.prevField = RR.EMPTY;
        this.prevFieldValue = 0;
        this.marks.fill(0);
        this.synchro.reset();
        this.queue = [];
    }
    start() { this.reset(); this.running = true; }
    stop() { this.reset(); this.running = false; }
    resetSync() {
        this.marks.fill(0);
        this.syncReady = false;
        this.synchro.reset();
        this.queue = [];
    }

    // Raw notification bytes in; decoded frames are queued (take them with takeFrames()).
    push(bytes) {
        if (!this.running) return;
        if (this.rxLen + bytes.length > MAX_RX) this.rxLen = 0;     // runaway: start over
        this.rx.set(bytes, this.rxLen);
        this.rxLen += bytes.length;
        this.processRx();
    }
    takeFrames() { const q = this.queue; this.queue = []; return q; }

    processRx() {
        let start = 0;
        for (;;) {
            let index = -1;
            for (let i = start; i < this.rxLen; ++i) if (this.rx[i] === 0) { index = i - start; break; }
            if (index === -1) { start = this.rxLen; break; }
            if (index !== 0) { ++this.orphans; this.orphanFound = true; }
            if (this.rxLen - start >= index + FRAME_SIZE) {
                const error = this.decodeFrame(this.rx.subarray(start + index, start + index + FRAME_SIZE));
                start += index + (error ? 1 : FRAME_SIZE);   // checksum error: drop only the 0
                this.orphanFound = false;
            }
            else { start += 0; break; }
        }
        if (start > 0) { this.rx.copyWithin(0, start, this.rxLen); this.rxLen -= start; }
    }

    parse(f, b) {
        const cs = u8(b[CS] + b[BVPL] + b[BVPM] + b[RRINDEX] + b[RRL] + b[RRM] + b[FCL]);
        if (cs !== 0) return FrameError.CheckSumError;
        f.BVPValue = b[BVPL] | (b[BVPM] << 8);
        f.field2Value = b[RRL] | (b[RRM] << 8);
        f.field2RRField = b[RRINDEX];
        f.FC = b[FCL];
        if (f.field2RRField === RR.RR_MOD_VALID) return FrameError.InvalidData;
        return FrameError.NoError;
    }

    // true = checksum error (only the leading 0 is consumed)
    decodeFrame(bytes) {
        const frame = newTpsFrame();
        frame.error = this.parse(frame, bytes);
        if (frame.error !== FrameError.NoError) {
            if (!this.orphanFound && this.syncReady) this.queue.push(frame);
            this.synchro.countFrame();
            return true;
        }
        const prevSync = this.syncReady;
        if (this.synchro.sync(frame)) this.syncReady = true;
        if (!prevSync && this.syncReady) {
            this.expectedFC = frame.FC;
            const sn = this.synchro.serialNumber();
            if (sn) this.info.SerialNumber = sn;
        }
        if (this.expectedFC !== frame.FC && this.syncReady) {
            if (!this.checkSequence(frame)) { this.resetSync(); return false; }
        }
        this.expectedFC = u8(frame.FC + 1);

        frame.BVPValue = this.synchro.decrypt(frame.BVPValue);
        const rr = frame.field2RRField;
        if (rr === RR.RAW_TEMP || rr === RR.ACC_DATA1 || rr === RR.ACC_DATA2 || rr === RR.RAW_SC)
            frame.field2Value = this.synchro.decrypt(frame.field2Value);

        this.updateFieldFlags(frame);
        frame.error = FrameError.NoError;
        if (rr === RR.ACC_DATA1 && this.syncReady) this.marks[TRACK.ACC1] = frame.FC;
        if (rr === RR.ACC_DATA2) this.marks[TRACK.ACC2] = frame.FC;
        if (rr === RR.ACC_DATA2 && this.prevField === RR.ACC_DATA1) {
            frame.fieldFlag = FieldFlag.Accelerometer;
            const a = decodeXYZ(this.prevFieldValue, frame.field2Value);
            frame.AccXValue = a.x; frame.AccYValue = a.y; frame.AccZValue = a.z;
        }
        this.prevField = rr;
        this.prevFieldValue = frame.field2Value;

        this.convert2Physical(frame);
        if (this.syncReady) {
            let bvp = f32(int16(frame.BVPValue) / 15.0) - 25.0;
            frame.BVP = bvp > 100 ? 100 : bvp < 0 ? 0 : f32(bvp);
            this.queue.push(frame);
        }
        return false;
    }

    // Lost frames since the last one: inserts per field, and the LFSR is advanced past them.
    checkSequence(frame) {
        const m = this.marks;
        let lostBVP = u8(frame.FC - m[TRACK.BVP]);
        if (lostBVP > 150) return false;
        lostBVP = u8(lostBVP - 1);
        const lost = (track, period) => {
            let n = u8(frame.FC - m[track]);
            n = u8(n - 1);
            n = Math.floor(n / period);
            m[track] = u8(m[track] + n * period);
            return n;
        };
        const lostBias = lost(TRACK.BVPBIAS, BVPBIAS_PERIOD);
        const lostTemp = lost(TRACK.TEMPERATURE, TEMPERATURE_PERIOD);
        const lostSC = lost(TRACK.SC, SC_PERIOD);
        const lostAcc1 = lost(TRACK.ACC1, ACC_PERIOD);
        const lostAcc2 = lost(TRACK.ACC2, ACC_PERIOD);
        frame.ScInserts = lostSC;
        frame.TempInserts = lostTemp;
        frame.AccInserts = Math.max(lostAcc1, lostAcc2);
        frame.BVPInserts = lostBVP;
        frame.BVPBIASInserts = lostBias;
        this.synchro.advance(lostBVP + lostTemp + lostSC + lostAcc1 + lostAcc2);
        return true;
    }

    updateFieldFlags(frame) {
        this.marks[TRACK.BVP] = frame.FC;
        frame.fieldFlag = FieldFlag.None;
        switch (frame.field2RRField) {
            case RR.BATT_LEVEL: frame.fieldFlag = FieldFlag.Battery; break;
            case RR.RAW_TEMP: frame.fieldFlag = FieldFlag.Temperature; this.marks[TRACK.TEMPERATURE] = frame.FC; break;
            case RR.RAW_SC: frame.fieldFlag = FieldFlag.SC; this.marks[TRACK.SC] = frame.FC; break;
            case RR.BVP_BIAS: frame.fieldFlag = FieldFlag.BVPBias; this.marks[TRACK.BVPBIAS] = frame.FC; break;
        }
    }

    convert2Physical(frame) {
        switch (frame.fieldFlag) {
            case FieldFlag.BVPBias: frame.BVPBias = frame.field2Value; break;
            case FieldFlag.Battery: {
                frame.BatteryLevel = f32(frame.field2Value / 1000.0);
                const a = 99.0 / (TPS_MAX_BATTERY_LEVEL - TPS_MIN_BATTERY_LEVEL);
                const b = 100 - TPS_MAX_BATTERY_LEVEL * a;
                frame.BatteryCharge = Math.min(100, Math.max(1, a * frame.BatteryLevel + b));
                this.info.BatteryLevel = frame.BatteryLevel;
                this.info.BatteryCharge = frame.BatteryCharge;
                break;
            }
            case FieldFlag.Accelerometer:
                frame.AccX = f32(frame.AccXValue * 0.015625);
                frame.AccY = f32(frame.AccYValue * 0.015625);
                frame.AccZ = f32(frame.AccZValue * 0.015625);
                break;
            case FieldFlag.SC: frame.SC = sc2Physical(frame.field2Value); break;
            case FieldFlag.Temperature: {
                let t = temperature2Physical(frame.field2Value);
                if (t > 50 || t < 0) t = this.lastTemperature !== -1 ? this.lastTemperature : 30;
                else this.lastTemperature = t;
                if (this.temperatureUnit === Units.Fahrenheit) t = f32(t * 1.8 + 32.0);
                if (this.temperatureUnit === Units.Kelvin) t = f32(t + 273.15);
                frame.Temperature = t;
                break;
            }
        }
        frame.BVP = int16(frame.BVPValue);
    }
}
