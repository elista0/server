// wireless/butterworth.js - Butterworth low-pass as a cascade of biquads, Direct Form II
// (same design as DSPFilters' Butterworth::LowPass<N>: analog prototype + bilinear transform
// pre-warped at the corner frequency, unity gain at DC).
export class ButterworthLowPass {
    constructor(order, sampleRate, cutoff) {
        const n = order, K = Math.tan(Math.PI * cutoff / sampleRate), K2 = K * K;
        this.stages = [];
        for (let k = 0; k < n / 2; ++k) {
            const q = 1 / (2 * Math.cos(Math.PI * (2 * k + 1) / (2 * n)));
            const norm = 1 / (1 + K / q + K2);
            const b0 = K2 * norm;
            this.stages.push({ b0, b1: 2 * b0, b2: b0, a1: 2 * (K2 - 1) * norm, a2: (1 - K / q + K2) * norm, w1: 0, w2: 0 });
        }
        if (n % 2) {                                   // odd order: one first-order section
            const norm = 1 / (1 + K);
            this.stages.push({ b0: K * norm, b1: K * norm, b2: 0, a1: (K - 1) * norm, a2: 0, w1: 0, w2: 0 });
        }
    }
    reset() { for (const s of this.stages) { s.w1 = 0; s.w2 = 0; } }
    // in place, 'count' samples of 'buf' (Float32Array or Float64Array)
    process(buf, count) {
        for (const s of this.stages) {
            const { b0, b1, b2, a1, a2 } = s;
            let w1 = s.w1, w2 = s.w2;
            for (let i = 0; i < count; ++i) {
                const w0 = buf[i] - a1 * w1 - a2 * w2;
                buf[i] = b0 * w0 + b1 * w1 + b2 * w2;
                w2 = w1; w1 = w0;
            }
            s.w1 = w1; s.w2 = w2;
        }
    }
}
