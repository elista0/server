// engine.js - game world: plane altitude from the control signal, scrolling goal rings,
// pass-through detection, adaptive reach range and scoring. Vertical is normalized 0..1
// (0 = just above the ground, 1 = top of the sky); horizontal is in canvas pixels.
//
// Adaptive range: rings are placed between a fixed low and an adaptive high (reachHigh). If the
// player keeps undershooting high rings (can't contract enough) reachHigh drops a little; if they
// clear high rings it rises - so new rings sit in the band the player can currently reach.

const PLANE_X_FRAC = 0.28;     // plane's fixed screen position
const FOLLOW_TAU = 0.11;       // altitude responsiveness (s)
const REACH_LOW = 0.12;        // lowest a ring is placed
const REACH_HIGH_MIN = 0.42, REACH_HIGH_MAX = 0.98;
const TOP_BAND = 0.66;         // a ring in the top 1/3 of the band counts as a "high" ring

export class GameEngine {
    constructor() {
        this.width = 1280; this.height = 720;
        this.speed = 240;          // px/s (slider)
        this.spacing = 420;        // px between rings (slider)
        this.ringRadius = 0.16;    // inner opening, fraction of play height (slider)
        this.reset();
    }
    reset() {
        this.scrollX = 0;
        this.plane = { y: 0.3, target: 0.3, vy: 0, pitch: 0 };
        this.rings = [];
        this.events = [];          // {kind:'pass'|'miss', x, y} drained by the renderer
        this.reachHigh = 0.8;
        this.passed = 0; this.missed = 0; this.streak = 0; this.best = 0;
        this.distance = 0;
        this.spawnAccum = this.spacing;   // spawn the first ring soon after start
        this.running = false;
    }
    resize(w, h) { this.width = w; this.height = h; }
    gateX() { return this.width * PLANE_X_FRAC; }

    setSpeed(v) { this.speed = v; }
    setSpacing(v) { this.spacing = v; }
    setRingRadius(v) { this.ringRadius = v; }

    start() { this.running = true; }
    pause() { this.running = false; }

    // control: 0..1 commanded altitude (from EMG or practice input)
    update(dt, control) {
        this.plane.target = Math.max(0, Math.min(1, control));
        const prevY = this.plane.y;
        const a = 1 - Math.exp(-Math.max(dt, 0.001) / FOLLOW_TAU);
        this.plane.y += (this.plane.target - this.plane.y) * a;
        this.plane.vy = (this.plane.y - prevY) / Math.max(dt, 0.001);
        this.plane.pitch += ((Math.max(-1, Math.min(1, this.plane.vy * 2.2))) - this.plane.pitch) * Math.min(1, dt * 10);
        if (!this.running) return;

        this.scrollX += this.speed * dt;
        this.distance += this.speed * dt;

        const gate = this.gateX();
        for (const r of this.rings) {
            const wasRight = r.x > gate;
            r.x -= this.speed * dt;
            if (!r.resolved && wasRight && r.x <= gate) this.resolve(r);
        }
        this.rings = this.rings.filter(r => r.x > -140);

        // spawn by distance travelled
        this.spawnAccum += this.speed * dt;
        if (this.spawnAccum >= this.spacing) { this.spawnAccum = 0; this.spawn(); }
    }

    spawn() {
        const lo = REACH_LOW, hi = this.reachHigh;
        let y = lo + Math.random() * (hi - lo);
        // avoid two near-identical heights in a row (more interesting flight)
        const last = this.rings[this.rings.length - 1];
        if (last && Math.abs(last.y - y) < 0.18) {
            y = last.y + (last.y > (lo + hi) / 2 ? -1 : 1) * (0.18 + Math.random() * 0.2);
            y = Math.max(lo, Math.min(hi, y));
        }
        this.rings.push({ x: this.width + 120, y, ir: this.ringRadius, resolved: false, result: null, resultT: 0, id: ++GameEngine._id });
    }

    resolve(r) {
        r.resolved = true;
        r.resultT = 0;
        const dy = this.plane.y - r.y;
        const through = Math.abs(dy) <= r.ir;
        const band = (r.y - REACH_LOW) / Math.max(1e-6, this.reachHigh - REACH_LOW);
        const high = band >= TOP_BAND;
        if (through) {
            r.result = 'pass';
            this.passed++; this.streak++; this.best = Math.max(this.best, this.streak);
            if (high) this.reachHigh = Math.min(REACH_HIGH_MAX, this.reachHigh + 0.04);   // can reach high -> push up
            this.events.push({ kind: 'pass', x: r.x, y: r.y });
        } else {
            r.result = 'miss';
            this.missed++; this.streak = 0;
            // undershoot on a high ring => can't contract enough -> lower the ceiling
            if (high && dy < -r.ir) this.reachHigh = Math.max(REACH_HIGH_MIN, this.reachHigh - 0.06);
            this.events.push({ kind: 'miss', x: r.x, y: r.y });
        }
    }

    // reach band for the HUD
    band() { return { low: REACH_LOW, high: this.reachHigh }; }
}
GameEngine._id = 0;
