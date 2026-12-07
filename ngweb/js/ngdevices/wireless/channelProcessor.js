// wireless/channelProcessor.js - one sensor's frames to session-rate samples (WirelessChannelProcessor.h)
// Per input value: gap fill (linear, up to 1 s) -> start alignment drop -> gain -> rate conversion -> emit.
// Channels: 0 = A, 1 = B, 2-4 accel X/Y/Z (g), 5-7 gyro X/Y/Z (deg/s). EEG channel 0 = zeros.
import { WirelessRateConverter, CHANNELS } from './rateConverter.js?v=8';
import { WMode, RATE_EMG, RATE_EXG, RATE_MOTION, ACCEL_GAIN, GYRO_GAIN, channelGain } from './defs.js?v=8';

const MAX_GAP_SECONDS = 1;

export class WirelessChannelProcessor {
    constructor(mode) {
        this.mode = mode;
        this.converter = new WirelessRateConverter(mode);
        this.drop = new Int32Array(CHANNELS);
        this.last = new Float64Array(CHANNELS);
        this.lastValid = new Uint8Array(CHANNELS);
        this.reset();
    }
    static isValidIndex(ch) { return ch >= 0 && ch < CHANNELS; }
    sessionRate(ch) { return ch >= 2 ? 128 : this.mode === WMode.EMG ? 2048 : 256; }
    inputRate(ch) { return ch >= 2 ? RATE_MOTION : this.mode === WMode.EMG ? RATE_EMG : RATE_EXG; }
    reset() {
        this.converter.reset();
        this.drop.fill(0);
        this.lastValid.fill(0);
        this.last.fill(0);
    }
    // this sensor is deltaMs behind the newest one in the group: drop that much input
    setAlignment(deltaMs) {
        for (let ch = 0; ch < CHANNELS; ++ch)
            this.drop[ch] = deltaMs > 0 ? Math.round(deltaMs * this.inputRate(ch) / 1000) : 0;
    }
    setCorrection(motion, c) { this.converter.setCorrection(motion, c); }

    // emit(channelIndex, value)
    process(f, emit) {
        if (f.kind === 'data') {
            this.processChannel(0, f.channelA, f.lostSamples, emit);
            const ch1 = this.processChannel(1, f.channelB, f.lostSamples, emit);
            if (this.mode === WMode.EEG) for (let k = 0; k < ch1; ++k) emit(0, 0);
        }
        else if (f.kind === 'motion') {
            const v = [f.accel[0] * ACCEL_GAIN, f.accel[1] * ACCEL_GAIN, f.accel[2] * ACCEL_GAIN,
                f.gyro[0] * GYRO_GAIN, f.gyro[1] * GYRO_GAIN, f.gyro[2] * GYRO_GAIN];
            for (let i = 0; i < 6; ++i) this.processValue(2 + i, v[i], f.lostPackets, emit);
        }
    }
    processChannel(ch, raw, lost, emit) {
        if (!raw || raw.length === 0 || !this.converter.isChannelAvailable(ch)) return 0;
        const gain = channelGain(this.mode, ch);
        let outputs = this.fillGap(ch, raw[0] * gain, lost, emit);
        for (const r of raw) outputs += this.feed(ch, r * gain, emit);
        return outputs;
    }
    processValue(ch, value, lost, emit) {
        if (!this.converter.isChannelAvailable(ch)) return 0;
        return this.fillGap(ch, value, lost, emit) + this.feed(ch, value, emit);
    }
    fillGap(ch, next, lost, emit) {
        if (lost <= 0 || lost > this.inputRate(ch) * MAX_GAP_SECONDS) return 0;
        const from = this.lastValid[ch] ? this.last[ch] : next;
        let outputs = 0;
        for (let k = 1; k <= lost; ++k) outputs += this.feed(ch, from + (next - from) * k / (lost + 1), emit);
        return outputs;
    }
    feed(ch, value, emit) {
        this.last[ch] = value;
        this.lastValid[ch] = 1;
        if (this.drop[ch] > 0) { --this.drop[ch]; return 0; }
        const n = this.converter.push(value, ch);
        const out = this.converter.out;
        for (let k = 0; k < n; ++k) emit(ch, out[k]);
        return n;
    }
}
