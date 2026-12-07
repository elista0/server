// wireless/rateConverter.js - sensor rates to session rates (WirelessRateConverter.h)
//   EMG  ch 1    2000 Hz  x128 hold -> 256 kHz  low-pass 650 Hz (8th)  /125 -> 2048 Hz
//   EKG  ch 0,1   500 Hz  x64  hold ->  32 kHz  low-pass  82 Hz (8th)  /125 ->  256 Hz  (ch 0 + 4 Hz low-pass)
//   EEG  ch 1     500 Hz  x64  hold ->  32 kHz  low-pass  82 Hz (8th)  /125 ->  256 Hz
//   all  ch 2-7   100 Hz  x32  hold ->   3.2 kHz (no filter)            /25  ->  128 Hz
// "/down" keeps one sample every 'down' with a fractional counter (drift correction).
import { ButterworthLowPass } from './butterworth.js?v=8';
import { WMode, RATE_EMG, RATE_EXG, RATE_MOTION } from './defs.js?v=8';

export const CHANNELS = 8;

export class WirelessRateConverter {
    constructor(mode) {
        this.mode = mode;
        this.paths = Array.from({ length: CHANNELS }, () => ({ enabled: false }));
        switch (mode) {
            case WMode.EMG: this.setup(1, 128, 125, 256000, 650, 0); break;
            case WMode.EKG: this.setup(0, 64, 125, 32000, 82, 4); this.setup(1, 64, 125, 32000, 82, 0); break;
            case WMode.EEG: this.setup(1, 64, 125, 32000, 82, 0); break;
        }
        for (let ch = 2; ch < CHANNELS; ++ch) this.setup(ch, 32, 25, 0, 0, 0);
        this.out = new Float32Array(4);
    }
    setup(ch, up, down, filterRate, cutoff, postCutoff) {
        this.paths[ch] = {
            enabled: true, up, down, acc: 1.0, nominalStep: 1 / down, step: 1 / down,
            work: new Float64Array(up),
            lowPass: cutoff > 0 ? new ButterworthLowPass(8, filterRate, cutoff) : null,
            postFilter: postCutoff > 0 ? new ButterworthLowPass(8, filterRate / down, postCutoff) : null,
            one: new Float64Array(1),
        };
    }
    isChannelAvailable(ch) { return ch >= 0 && ch < CHANNELS && this.paths[ch].enabled; }
    outputRate(ch) { return !this.isChannelAvailable(ch) ? 0 : ch >= 2 ? 128 : this.mode === WMode.EMG ? 2048 : 256; }
    inputRate(ch) { return !this.isChannelAvailable(ch) ? 0 : ch >= 2 ? RATE_MOTION : this.mode === WMode.EMG ? RATE_EMG : RATE_EXG; }
    static channelStatusMask(mode) { return mode === WMode.EMG ? 0xFE : 0xFF; }
    reset() {
        for (const p of this.paths) {
            if (!p.enabled) continue;
            p.acc = 1.0;
            if (p.lowPass) p.lowPass.reset();
            if (p.postFilter) p.postFilter.reset();
        }
    }
    // data (channels 0-1) or motion (2-7) stream; c > 0 keeps slightly fewer samples
    setCorrection(motion, c) {
        for (let ch = motion ? 2 : 0; ch < (motion ? CHANNELS : 2); ++ch)
            if (this.paths[ch].enabled) this.paths[ch].step = this.paths[ch].nominalStep * (1 - c);
    }
    // One input sample in; outputs in this.out, returns how many (0..2).
    push(value, ch) {
        if (!this.isChannelAvailable(ch)) return 0;
        const p = this.paths[ch], block = p.work;
        block.fill(value);                                      // zero-order hold
        if (p.lowPass) p.lowPass.process(block, p.up);
        let n = 0;
        for (let i = 0; i < p.up; ++i) {
            const keep = p.acc >= 1.0 - 1e-9;
            if (keep) p.acc -= 1.0;
            p.acc += p.step;
            if (!keep) continue;
            let v = block[i];
            if (p.postFilter) { p.one[0] = v; p.postFilter.process(p.one, 1); v = p.one[0]; }
            if (n < 4) this.out[n++] = v;
        }
        return n;
    }
}
