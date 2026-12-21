// engine.js - game world for EMG Runner: a runner that jumps obstacles of random height and
// length. The EMG control (0..1) drives a *charged jump*: a contraction above a threshold while
// grounded is captured over a short window, and the peak decides how high the runner launches -
// so a firm contraction clears a tall obstacle, a light one a low one.
//
// Horizontal is in canvas pixels (the world scrolls left); vertical is normalized where y = 0 is
// the ground (feet down) and y grows upward (y ~ 1.1 is the highest a full-strength jump reaches).
//
// Adaptive range: obstacle height is random between a fixed low and an adaptive ceiling
// (obstMax). If the player keeps hitting *tall* obstacles (can't jump high enough) the ceiling
// drops a little; if they clear them it rises - so new obstacles stay in the range the player can
// currently clear.

const RUNNER_X_FRAC = 0.22;    // runner's fixed screen position
const GRAV = 3.0;              // gravity (normalized units / s^2)
const APEX_MIN = 0.20;         // jump apex at the threshold contraction
const APEX_MAX = 1.12;         // jump apex at full contraction
const JUMP_ON = 0.28;          // contraction level that begins a jump
const JUMP_OFF = 0.16;         // must fall below this to re-arm the next jump
const CHARGE_MAX = 0.18;       // max time to read the contraction peak before launching (s)
const RUNNER_HALF = 14;        // collision half-width (px) - a touch forgiving vs the drawing
const RUNNER_BODY = 0.14;      // collision body height (normalized) above the feet

const OBST_LOW = 0.14;         // lowest obstacle
const OBST_MAX_MIN = 0.32, OBST_MAX_MAX = 0.95;
const TALL_FRAC = 0.55;        // an obstacle in the top part of the band counts as "tall"

export class GameEngine {
    constructor() {
        this.width = 1280; this.height = 720;
        this.speed = 240;         // px/s (slider)
        this.spacing = 460;       // px between obstacles (slider)
        this.maxWidth = 90;       // upper bound of obstacle length in px (slider)
        this.reset();
    }
    reset() {
        this.scrollX = 0;
        this.runner = { y: 0, vy: 0, onGround: true, runPhase: 0, hitFlash: 0 };
        this.obstacles = [];
        this.events = [];          // {kind:'pass'|'miss'|'land'|'jump'|'bump', x, y} drained by renderer
        this.obstMax = 0.60;       // adaptive height ceiling
        this.charging = false; this.chargeT = 0; this.chargePeak = 0; this.canJump = true;
        this.chargeFrac = 0;
        this.passed = 0; this.missed = 0; this.streak = 0; this.best = 0;
        this.distance = 0;
        this.spawnAccum = this.spacing * 0.6;   // first obstacle a little after start
        this.running = false;
    }
    resize(w, h) { this.width = w; this.height = h; }
    runnerX() { return this.width * RUNNER_X_FRAC; }

    setSpeed(v) { this.speed = v; }
    setSpacing(v) { this.spacing = v; }
    setMaxWidth(v) { this.maxWidth = v; }

    start() { this.running = true; }
    pause() { this.running = false; }

    // control: 0..1 muscle level (from EMG or practice input)
    update(dt, control) {
        const lv = Math.max(0, Math.min(1, control));
        const R = this.runner;

        // ---- jump control (charged take-off) ----
        if (R.onGround) {
            R.y = 0; R.vy = 0;
            if (!this.charging && this.canJump && lv > JUMP_ON) { this.charging = true; this.chargeT = 0; this.chargePeak = lv; }
            if (this.charging) {
                this.chargeT += dt;
                this.chargePeak = Math.max(this.chargePeak, lv);
                const released = lv < this.chargePeak - 0.06;      // contraction peaked and eased
                if (released || this.chargeT >= CHARGE_MAX || lv >= 0.98) {
                    const apex = this.apexFor(this.chargePeak);
                    R.vy = Math.sqrt(2 * GRAV * apex);
                    R.onGround = false;
                    this.charging = false; this.canJump = false;
                    if (this.running) this.events.push({ kind: 'jump', x: this.runnerX(), y: 0 });
                }
            }
        } else {
            R.vy -= GRAV * dt;
            R.y += R.vy * dt;
            if (R.y <= 0) {
                R.y = 0; R.vy = 0; R.onGround = true;
                if (this.running) this.events.push({ kind: 'land', x: this.runnerX(), y: 0 });
            }
        }
        if (lv < JUMP_OFF) this.canJump = true;                   // released -> next jump allowed
        this.chargeFrac = this.charging ? Math.min(1, this.chargeT / CHARGE_MAX) : 0;
        if (R.hitFlash > 0) R.hitFlash = Math.max(0, R.hitFlash - dt);
        // leg cadence (only while on the ground)
        if (R.onGround) R.runPhase += dt * (6 + this.speed / 90);

        if (!this.running) return;

        this.scrollX += this.speed * dt;
        this.distance += this.speed * dt;

        const rx = this.runnerX();
        for (const o of this.obstacles) {
            o.x -= this.speed * dt;
            // collision while overlapping horizontally and the feet are below the top
            if (!o.resolved) {
                const overlapX = (rx + RUNNER_HALF > o.x) && (rx - RUNNER_HALF < o.x + o.w);
                if (overlapX && R.y < o.h - 0.002) {
                    o.hit = true; R.hitFlash = 0.35;
                    if (!o.touched) { o.touched = true; this.events.push({ kind: 'bump', x: rx, y: Math.max(R.y, 0) }); }
                }
                if (o.x + o.w < rx - RUNNER_HALF) this.resolve(o);
            }
        }
        this.obstacles = this.obstacles.filter(o => o.x + o.w > -80);

        // spawn by distance travelled
        this.spawnAccum += this.speed * dt;
        if (this.spawnAccum >= this.spacing) { this.spawnAccum = 0; this.spawn(); }
    }

    spawn() {
        const h = OBST_LOW + Math.random() * (this.obstMax - OBST_LOW);
        const w = 26 + Math.random() * Math.max(10, this.maxWidth - 26);
        const tall = h > OBST_LOW + TALL_FRAC * (this.obstMax - OBST_LOW);
        const styles = ['crate', 'stone', 'hedge'];
        this.obstacles.push({
            x: this.width + 90, w, h, tall,
            style: styles[(GameEngine._id) % styles.length],
            hit: false, touched: false, resolved: false, result: null, resultT: 0, id: ++GameEngine._id,
        });
    }

    resolve(o) {
        o.resolved = true; o.resultT = 0;
        if (o.hit) {
            o.result = 'miss';
            this.missed++; this.streak = 0;
            if (o.tall) this.obstMax = Math.max(OBST_MAX_MIN, this.obstMax - 0.06);   // couldn't clear -> lower ceiling
            this.events.push({ kind: 'miss', x: o.x + o.w, y: o.h });
        } else {
            o.result = 'pass';
            this.passed++; this.streak++; this.best = Math.max(this.best, this.streak);
            if (o.tall) this.obstMax = Math.min(OBST_MAX_MAX, this.obstMax + 0.03);   // cleared a tall one -> raise
            this.events.push({ kind: 'pass', x: o.x + o.w, y: o.h });
        }
    }

    // jump apex (normalized height) for a given contraction level (0..1)
    apexFor(level) {
        const s = Math.max(0, Math.min(1, (level - JUMP_ON) / (1 - JUMP_ON)));
        return APEX_MIN + s * (APEX_MAX - APEX_MIN);
    }
    // contraction level (0..1) needed to clear a given obstacle height - same scale as level(),
    // used for the HUD target marker and tuning. Inverse of apexFor, with a small clearance margin.
    requiredStrength(h) {
        const apexNeeded = Math.min(APEX_MAX, h + 0.08);
        const s = (apexNeeded - APEX_MIN) / (APEX_MAX - APEX_MIN);
        return Math.max(0, Math.min(1, JUMP_ON + Math.max(0, s) * (1 - JUMP_ON)));
    }
    // next obstacle still ahead of the runner
    nextObstacle() {
        const rx = this.runnerX();
        let best = null;
        for (const o of this.obstacles) if (!o.resolved && o.x + o.w >= rx - RUNNER_HALF && (!best || o.x < best.x)) best = o;
        return best;
    }
    band() { return { low: this.requiredStrength(OBST_LOW), high: this.requiredStrength(this.obstMax), jump: JUMP_ON }; }
}
GameEngine._id = 0;
