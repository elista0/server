// emg.js - turns the EMG channel into a 0..1 control signal for the game.
//
// Real path: reads the connected EMG channel each frame (physical uV), keeps a sliding-window
// RMS, lightly smooths it, and maps [relax .. max] (from calibration) to [0 .. 1].
// Practice path: no sensor - the control is driven directly (pointer/keyboard), so the game is
// playable and testable without hardware. Both expose the same interface: pump(dt) then level().

const RMS_WINDOW_S = 0.20;     // sliding RMS window
const SMOOTH_TAU_S = 0.12;     // extra smoothing on the control (plane feel)

export class EmgControl {
    constructor() {
        this.session = null;
        this.channel = null;
        this.sampleRate = 2048;
        this.sq = new Float32Array(1);   // ring buffer of squared samples
        this.sqPos = 0; this.sqCount = 0; this.sqSum = 0;
        this.rms = 0;                    // raw window RMS (uV)
        this.smoothed = 0;               // smoothed RMS used for control
        this.relax = 0; this.max = 1;    // calibration bounds
        this.manual = false;
        this.manualTarget = 0;
        this.read = new Float32Array(8192);
        this.recording = null;           // calibration sample collector
    }

    // Attach a connected session channel (real EMG).
    attach(session, channelHandle, sampleRate) {
        this.session = session;
        this.channel = channelHandle;
        this.sampleRate = sampleRate || 2048;
        const n = Math.max(1, Math.round(RMS_WINDOW_S * this.sampleRate));
        this.sq = new Float32Array(n);
        this.sqPos = 0; this.sqCount = 0; this.sqSum = 0;
        this.manual = false;
    }
    // Practice mode: control is set directly with setManual(0..1).
    usePractice() {
        this.manual = true;
        this.relax = 0; this.max = 1;
        this.manualTarget = 0;
    }
    setManual(v) { this.manualTarget = Math.max(0, Math.min(1, v)); }

    // Pull new samples and update the RMS. Call once per frame.
    pump(dt) {
        if (this.manual) {
            this.rms = this.manualTarget;              // already 0..1 in practice
        } else if (this.session && this.channel != null) {
            let avail = this.session.getAvailableData(this.channel);
            while (avail > 0) {
                const want = Math.min(avail, this.read.length);
                const got = this.session.getData(this.channel, this.read, want);
                if (got <= 0) break;
                for (let i = 0; i < got; ++i) this.pushSample(this.read[i]);
                avail -= got;
            }
            this.rms = this.sqCount ? Math.sqrt(this.sqSum / this.sqCount) : 0;
        }
        // light smoothing toward the current rms
        const a = 1 - Math.exp(-Math.max(dt, 0.001) / SMOOTH_TAU_S);
        this.smoothed += (this.rms - this.smoothed) * a;
        if (this.recording) this.recording.push(this.rms);
    }

    pushSample(v) {
        const s = v * v, n = this.sq.length;
        this.sqSum += s - this.sq[this.sqPos];
        this.sq[this.sqPos] = s;
        this.sqPos = (this.sqPos + 1) % n;
        if (this.sqCount < n) this.sqCount++;
    }

    // 0 at relax, 1 at calibrated max contraction.
    level() {
        if (this.manual) return this.manualTarget;
        const span = this.max - this.relax;
        if (span <= 1e-6) return 0;
        return Math.max(0, Math.min(1, (this.smoothed - this.relax) / span));
    }
    rawRms() { return this.rms; }

    // ---- calibration: collect RMS samples for a phase, then summarise ----
    beginRecording() { this.recording = []; }
    endRecording() {
        const s = this.recording || [];
        this.recording = null;
        if (!s.length) return { mean: 0, p20: 0, p50: 0, p80: 0, max: 0 };
        const a = s.slice().sort((x, y) => x - y);
        const q = (p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
        return { mean: s.reduce((x, y) => x + y, 0) / s.length, p20: q(0.2), p50: q(0.5), p80: q(0.8), max: a[a.length - 1] };
    }
    // Apply calibration results. relaxStat ~ median at rest; contractStat ~ p80 contracting.
    calibrate(relaxStat, contractStat) {
        this.relax = relaxStat;
        // keep a sane separation so noise at rest never reads as full contraction
        this.max = Math.max(contractStat, relaxStat * 1.4 + 1e-3, relaxStat + 1e-3);
        this.smoothed = this.relax;
    }
    isCalibrated() { return this.manual || this.max > this.relax + 1e-6; }
}
