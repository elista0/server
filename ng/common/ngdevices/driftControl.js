// driftControl.js - keeps all data streams of a session at the same pace (DriftControl.h)
//
// A stream = channels that arrive together: a TPS device, a wireless sensor's data packets
// (channels 0-1), a wireless sensor's motion packets (2-7). The session reports once a second
// each stream's position (seconds delivered by its fastest channel, averaged over every frame
// of that second). Reference = median position. A PI loop turns each stream's distance from the
// median into a rate correction (1e-6 = 1 ppm) for its rate converters. During a 30 s baseline
// after every flush, a straight line fitted to each stream's distance gives its zero and its rate
// difference, so the correction starts right away.
const Phase = { Settling: 0, Baseline: 1, Running: 2 };

export class DriftControl {
    static LOOP_TIME_S = 60.0;
    static FILTER_TIME_S = 10.0;
    static MAX_CORRECTION = 1e-2;
    static SETTLE_MS = 3000;
    static BASELINE_MS = 30000;
    static MAX_STEP_S = 5.0;
    static STALE_MS = 500;
    static KP = 1.4 / DriftControl.LOOP_TIME_S;
    static KI = 1.0 / (DriftControl.LOOP_TIME_S * DriftControl.LOOP_TIME_S);

    constructor() { this.clear(); }
    clear() {
        this.streams = new Map();
        this.phase = Phase.Settling;
        this.phaseEnd = 0;
        this.baselineStart = 0;
        this.lastUpdate = 0;
    }
    // flush, pause/resume, outage: new zero after SETTLE_MS; learned corrections are kept
    requestRebase(nowMs) {
        this.phase = Phase.Settling;
        this.phaseEnd = nowMs + DriftControl.SETTLE_MS;
    }
    static clamp(v) { const m = DriftControl.MAX_CORRECTION; return Math.max(-m, Math.min(m, v)); }
    static median(v) {
        const s = [...v].sort((a, b) => a - b), n = s.length;
        return n % 2 ? s[(n - 1) / 2] : 0.5 * (s[n / 2 - 1] + s[n / 2]);
    }
    state(id) {
        let s = this.streams.get(id);
        if (!s) { s = { offset: 0, sum: 0, st: 0, stt: 0, sty: 0, slope: 0, count: 0, error: 0, filtered: 0, integral: 0, correction: 0 }; this.streams.set(id, s); }
        return s;
    }
    deviations(positions) {
        const ids = [...positions.keys()];
        if (ids.some(id => !this.streams.has(id))) return null;
        const vals = ids.map(id => positions.get(id));
        if (vals.length === 0) return [];
        const m = DriftControl.median(vals);
        return vals.map(v => v - m);
    }
    // positions: Map(streamId -> seconds delivered)
    update(positions, nowMs) {
        if (this.phase === Phase.Settling) {
            if (nowMs < this.phaseEnd) return;
            for (const id of positions.keys()) {
                const s = this.state(id);
                s.offset = s.sum = s.st = s.stt = s.sty = 0;
                s.count = 0;
                s.error = s.filtered = 0;
                s.correction = s.integral;
            }
            this.phase = Phase.Baseline;
            this.phaseEnd = nowMs + DriftControl.BASELINE_MS;
            this.baselineStart = nowMs;
            this.lastUpdate = nowMs;
        }
        const dev = this.deviations(positions);
        if (dev === null) { this.requestRebase(nowMs); return; }
        const n = dev.length;
        if (n < 2) return;
        const ids = [...positions.keys()];

        if (this.phase === Phase.Baseline) {
            const t = (nowMs - this.baselineStart) / 1000;
            ids.forEach((id, i) => {
                const s = this.streams.get(id), y = dev[i];
                s.sum += y; s.st += t; s.stt += t * t; s.sty += t * y; ++s.count;
            });
            if (nowMs < this.phaseEnd) return;
            const slopes = ids.map(id => {
                const s = this.streams.get(id), k = s.count, den = k * s.stt - s.st * s.st;
                const slope = (k >= 3 && den > 0) ? (k * s.sty - s.st * s.sum) / den : 0;
                s.offset = k ? (s.sum - slope * s.st) / k - slope * (DriftControl.SETTLE_MS / 1000) : 0;
                s.slope = slope;
                return slope;
            });
            const common = DriftControl.median(slopes);
            for (const id of ids) {
                const s = this.streams.get(id);
                s.integral = DriftControl.clamp(s.integral + (s.slope - common));
                s.correction = s.integral;
            }
            this.phase = Phase.Running;
            this.lastUpdate = nowMs;
            return;
        }

        let dt = (nowMs - this.lastUpdate) / 1000;
        this.lastUpdate = nowMs;
        if (dt <= 0) return;
        if (dt > DriftControl.MAX_STEP_S) dt = DriftControl.MAX_STEP_S;
        const integrals = ids.map((id, i) => {
            const s = this.streams.get(id);
            s.error = dev[i] - s.offset;
            s.filtered += (s.error - s.filtered) * Math.min(1, dt / DriftControl.FILTER_TIME_S);
            s.integral += DriftControl.KI * s.filtered * dt;
            return s.integral;
        });
        const common = DriftControl.median(integrals);
        for (const id of ids) {
            const s = this.streams.get(id);
            s.integral = DriftControl.clamp(s.integral - common);
            s.correction = DriftControl.clamp(s.integral + DriftControl.KP * s.filtered);
        }
    }
    correction(id) { const s = this.streams.get(id); return s ? s.correction : 0; }
    error(id) { const s = this.streams.get(id); return s ? s.filtered : 0; }
}
