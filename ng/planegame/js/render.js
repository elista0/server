// render.js - canvas renderer: parallax scenery, a shaded airplane, 3D goal rings, particles
// and a HUD effort meter. Static scenery layers are built once per resize and scrolled by
// blitting; only the plane, rings and particles are drawn from scratch each frame.

export class Renderer {
    constructor(canvas) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: false });
        this.t = 0;
        this.particles = [];
        this.dpr = 1;
        this.resize();
    }

    resize() {
        const r = this.canvas.getBoundingClientRect();
        this.dpr = Math.min(2, window.devicePixelRatio || 1);
        this.w = Math.max(320, Math.round(r.width));
        this.h = Math.max(240, Math.round(r.height));
        this.canvas.width = Math.round(this.w * this.dpr);
        this.canvas.height = Math.round(this.h * this.dpr);
        this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        this.groundH = Math.round(this.h * 0.16);
        this.groundY = this.h - this.groundH;
        this.areaTop = Math.round(this.h * 0.06);
        this.buildLayers();
    }
    // normalized y (0 ground .. 1 top) -> screen y
    sy(yn) { return this.groundY - yn * (this.groundY - this.areaTop); }

    buildLayers() {
        const w = this.w, h = this.h;
        // sky
        this.sky = offscreen(w, h);
        const g = this.sky.getContext('2d').createLinearGradient(0, 0, 0, this.groundY);
        g.addColorStop(0, '#6db8f0'); g.addColorStop(0.55, '#a8d6f5'); g.addColorStop(1, '#dceffb');
        const sc = this.sky.getContext('2d'); sc.fillStyle = g; sc.fillRect(0, 0, w, h);
        // mountains (far) and hills (near) - periodic strips, width 2w, edges meet at the horizon
        this.mountains = silhouette(w * 2, h, this.groundY, [['#9fb6cf', 0.30, 7, 0.0], ['#b7c8da', 0.22, 11, 0.15]]);
        this.hills = silhouette(w * 2, h, this.groundY + 4, [['#8fc97a', 0.17, 6, 0.0], ['#7bbd68', 0.12, 9, 0.2]]);
        // ground tile
        this.ground = makeGround(260, this.groundH);
        // cloud sprites
        this.clouds = [0, 1, 2].map(i => makeCloud(160 + i * 60, 80 + i * 24));
        // place clouds at world positions
        this.cloudPos = [];
        for (let i = 0; i < 6; i++) this.cloudPos.push({ s: this.clouds[i % 3], x: Math.random() * w * 2, y: this.areaTop + Math.random() * (this.groundY - this.areaTop) * 0.5, p: 0.06 + Math.random() * 0.05, scale: 0.7 + Math.random() * 0.6 });
    }

    draw(engine, emg, dt) {
        this.t += dt;
        const ctx = this.ctx, w = this.w, h = this.h, sx = engine.scrollX;
        ctx.drawImage(this.sky, 0, 0);
        this.sun(ctx);
        this.parallaxStrip(ctx, this.mountains, sx * 0.05);
        this.parallaxStrip(ctx, this.hills, sx * 0.14);
        this.drawClouds(ctx, sx);
        this.drawGround(ctx, sx);

        // rings: far (right) halves behind the plane
        const gate = engine.gateX();
        for (const r of engine.rings) this.ring(ctx, engine, r, 'far', dt);
        // plane + contrail
        this.plane(ctx, engine);
        // rings: near (left) halves in front of the plane
        for (const r of engine.rings) this.ring(ctx, engine, r, 'near', 0);

        // events -> particles
        for (const e of engine.events) this.burst(e.kind, e.x, this.sy(e.y));
        engine.events.length = 0;
        this.drawParticles(ctx, dt);

        this.hud(ctx, engine, emg);
    }

    sun(ctx) {
        const x = this.w * 0.82, y = this.h * 0.18, R = Math.min(this.w, this.h) * 0.07;
        const gl = ctx.createRadialGradient(x, y, R * 0.3, x, y, R * 3.2);
        gl.addColorStop(0, 'rgba(255,250,224,0.95)'); gl.addColorStop(0.2, 'rgba(255,244,190,0.5)'); gl.addColorStop(1, 'rgba(255,244,190,0)');
        ctx.fillStyle = gl; ctx.beginPath(); ctx.arc(x, y, R * 3.2, 0, 7); ctx.fill();
        ctx.fillStyle = '#fff6d0'; ctx.beginPath(); ctx.arc(x, y, R, 0, 7); ctx.fill();
    }
    parallaxStrip(ctx, strip, offset) {
        const W = strip.width, off = ((offset % W) + W) % W;
        ctx.drawImage(strip, -off, 0);
        ctx.drawImage(strip, W - off, 0);
    }
    drawClouds(ctx, sx) {
        const span = this.w * 2;
        for (const c of this.cloudPos) {
            let x = (c.x - sx * c.p) % span; if (x < -200) x += span;
            ctx.globalAlpha = 0.9;
            ctx.drawImage(c.s, x, c.y, c.s.width * c.scale, c.s.height * c.scale);
            ctx.drawImage(c.s, x - span, c.y, c.s.width * c.scale, c.s.height * c.scale);
        }
        ctx.globalAlpha = 1;
    }
    drawGround(ctx, sx) {
        const tile = this.ground, off = (sx * 0.6) % tile.width;
        for (let x = -off; x < this.w; x += tile.width) ctx.drawImage(tile, x, this.groundY);
        // horizon line shade
        ctx.fillStyle = 'rgba(80,120,70,0.25)'; ctx.fillRect(0, this.groundY, this.w, 2);
    }

    // ---- goal ring (gate) ----
    ring(ctx, engine, r, side, dt) {
        if (dt) r.resultT = (r.resultT || 0) + dt;
        const cx = r.x, cy = this.sy(r.y);
        const playH = this.groundY - this.areaTop;
        const ry = r.ir * playH;            // inner opening (radius)
        const tube = Math.max(9, ry * 0.26);
        const R = ry + tube;                // outer
        const rx = R * 0.52;                // horizontal foreshortening
        const rxi = ry * 0.52;
        let color = ['#ffcf5a', '#e59a1e'];
        if (r.result === 'pass') color = ['#8ef0a2', '#28a55a'];
        if (r.result === 'miss') color = ['#ff9a8e', '#d23b2b'];

        ctx.save();
        // clip to far (x>=cx) or near (x<cx) half
        ctx.beginPath();
        if (side === 'far') ctx.rect(cx, 0, this.w, this.h); else ctx.rect(0, 0, cx, this.h);
        ctx.clip();

        // glow for the next unresolved target
        if (!r.resolved && engine.rings.find(k => !k.resolved && k.x >= engine.gateX()) === r && side === 'far') {
            const pulse = 0.5 + 0.5 * Math.sin(this.t * 6);
            ctx.shadowColor = 'rgba(255,221,120,' + (0.5 + 0.4 * pulse) + ')'; ctx.shadowBlur = 24 + 10 * pulse;
        }
        // outer tube
        const grad = ctx.createLinearGradient(cx - rx, 0, cx + rx, 0);
        grad.addColorStop(0, color[0]); grad.addColorStop(0.5, color[1]); grad.addColorStop(1, color[1]);
        ctx.lineWidth = tube; ctx.strokeStyle = grad;
        ctx.beginPath(); ctx.ellipse(cx, cy, rx, R, 0, 0, Math.PI * 2); ctx.stroke();
        ctx.shadowBlur = 0;
        // inner rim shadow (depth)
        ctx.lineWidth = Math.max(2, tube * 0.33); ctx.strokeStyle = 'rgba(0,0,0,0.28)';
        ctx.beginPath(); ctx.ellipse(cx, cy, rxi, ry, 0, 0, Math.PI * 2); ctx.stroke();
        // top highlight
        ctx.lineWidth = Math.max(1.5, tube * 0.22); ctx.strokeStyle = 'rgba(255,255,255,0.55)';
        ctx.beginPath(); ctx.ellipse(cx, cy - 0, rx, R, 0, Math.PI * 1.15, Math.PI * 1.6); ctx.stroke();
        ctx.restore();

        if (r.result === 'pass' && side === 'near') {
            const a = Math.max(0, 1 - r.resultT * 2.2);
            if (a > 0) { ctx.strokeStyle = 'rgba(120,255,150,' + a + ')'; ctx.lineWidth = 3; const s = 1 + r.resultT * 2.5; ctx.beginPath(); ctx.ellipse(cx, cy, rx * s, R * s, 0, 0, 7); ctx.stroke(); }
        }
    }

    // ---- airplane ----
    plane(ctx, engine) {
        const x = engine.gateX(), y = this.sy(engine.plane.y);
        const L = Math.max(70, this.h * 0.12);     // length
        const pitch = -engine.plane.pitch * 0.5;

        // contrail
        for (let i = 1; i <= 14; i++) {
            const a = (1 - i / 14) * 0.22;
            ctx.fillStyle = 'rgba(255,255,255,' + a + ')';
            ctx.beginPath(); ctx.arc(x - L * 0.5 - i * L * 0.18, y + i * 0.4, L * 0.07 * (1 - i / 20), 0, 7); ctx.fill();
        }

        ctx.save();
        ctx.translate(x, y); ctx.rotate(pitch);
        const s = L / 100;   // model is ~100 units long
        ctx.scale(s, s);

        // belly shadow
        ctx.fillStyle = 'rgba(0,0,0,0.12)'; ctx.beginPath(); ctx.ellipse(0, 20, 46, 9, 0, 0, 7); ctx.fill();

        // rear wing (far)
        ctx.fillStyle = '#c9ccd4';
        ctx.beginPath(); ctx.moveTo(-6, 2); ctx.lineTo(-30, 22); ctx.lineTo(2, 20); ctx.lineTo(10, 4); ctx.closePath(); ctx.fill();

        // tail fin
        ctx.fillStyle = '#d64b4b';
        ctx.beginPath(); ctx.moveTo(-40, -2); ctx.lineTo(-54, -26); ctx.lineTo(-40, -22); ctx.lineTo(-30, -2); ctx.closePath(); ctx.fill();
        // horizontal stabiliser
        ctx.fillStyle = '#e4e7ee';
        ctx.beginPath(); ctx.moveTo(-40, 0); ctx.lineTo(-58, -6); ctx.lineTo(-40, -6); ctx.closePath(); ctx.fill();

        // fuselage
        const fus = ctx.createLinearGradient(0, -18, 0, 20);
        fus.addColorStop(0, '#ffffff'); fus.addColorStop(0.5, '#eef0f4'); fus.addColorStop(1, '#b9bdc8');
        ctx.fillStyle = fus;
        ctx.beginPath();
        ctx.moveTo(44, 0);                         // nose tip
        ctx.quadraticCurveTo(40, -16, 10, -16);
        ctx.quadraticCurveTo(-30, -15, -48, -3);
        ctx.quadraticCurveTo(-54, 0, -48, 5);
        ctx.quadraticCurveTo(-30, 15, 10, 15);
        ctx.quadraticCurveTo(40, 15, 44, 0);
        ctx.closePath(); ctx.fill();
        // cheat line / stripe
        ctx.strokeStyle = '#2f6fb0'; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(-46, 2); ctx.quadraticCurveTo(0, 4, 40, 1); ctx.stroke();

        // cockpit
        const cg = ctx.createLinearGradient(14, -14, 20, -4);
        cg.addColorStop(0, '#bfe2ff'); cg.addColorStop(1, '#4b7fae');
        ctx.fillStyle = cg;
        ctx.beginPath(); ctx.moveTo(26, -12); ctx.quadraticCurveTo(14, -16, 8, -8); ctx.lineTo(24, -6); ctx.closePath(); ctx.fill();
        // windows
        ctx.fillStyle = '#8fc0e6'; for (let i = 0; i < 4; i++) { ctx.beginPath(); ctx.arc(-4 - i * 9, -3, 2.3, 0, 7); ctx.fill(); }

        // near wing (over fuselage)
        const wg = ctx.createLinearGradient(0, 6, 0, 26);
        wg.addColorStop(0, '#eef0f5'); wg.addColorStop(1, '#aeb3bf');
        ctx.fillStyle = wg;
        ctx.beginPath(); ctx.moveTo(14, 8); ctx.lineTo(-18, 30); ctx.lineTo(16, 26); ctx.lineTo(26, 10); ctx.closePath(); ctx.fill();

        // propeller
        ctx.save(); ctx.translate(46, 0);
        const ang = this.t * 42;
        ctx.fillStyle = 'rgba(40,44,52,0.25)'; ctx.beginPath(); ctx.arc(0, 0, 20, 0, 7); ctx.fill();   // spin disk
        ctx.rotate(ang); ctx.fillStyle = '#2b2f36';
        for (let b = 0; b < 3; b++) { ctx.rotate(Math.PI * 2 / 3); ctx.beginPath(); ctx.ellipse(0, -11, 2.6, 11, 0, 0, 7); ctx.fill(); }
        ctx.restore();
        ctx.fillStyle = '#d64b4b'; ctx.beginPath(); ctx.arc(46, 0, 4.5, 0, 7); ctx.fill();   // spinner
        ctx.restore();
    }

    // ---- particles ----
    burst(kind, x, y) {
        const n = kind === 'pass' ? 20 : 12;
        for (let i = 0; i < n; i++) {
            const a = Math.random() * 7, sp = 40 + Math.random() * 160;
            this.particles.push({
                x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 40, life: 0.6 + Math.random() * 0.5,
                age: 0, size: 2 + Math.random() * 3,
                color: kind === 'pass' ? (Math.random() < 0.5 ? '#9af7b0' : '#ffe27a') : '#ff8b7a',
            });
        }
        if (this.particles.length > 240) this.particles.splice(0, this.particles.length - 240);
    }
    drawParticles(ctx, dt) {
        for (const p of this.particles) {
            p.age += dt; p.vy += 220 * dt; p.x += p.vx * dt; p.y += p.vy * dt;
        }
        this.particles = this.particles.filter(p => p.age < p.life);
        for (const p of this.particles) {
            ctx.globalAlpha = Math.max(0, 1 - p.age / p.life);
            ctx.fillStyle = p.color; ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, 7); ctx.fill();
        }
        ctx.globalAlpha = 1;
    }

    // ---- HUD ----
    hud(ctx, engine, emg) {
        ctx.font = '600 20px "Segoe UI", system-ui, sans-serif';
        ctx.textBaseline = 'top'; ctx.textAlign = 'left';
        // score pill
        roundRect(ctx, 14, 12, 150, 64, 10, 'rgba(10,20,40,0.55)');
        ctx.fillStyle = '#fff'; ctx.fillText('Score ' + engine.passed, 26, 20);
        ctx.font = '13px "Segoe UI", system-ui, sans-serif'; ctx.fillStyle = '#cfe0f5';
        ctx.fillText('streak ' + engine.streak + '  ·  best ' + engine.best, 26, 48);
        ctx.fillText('missed ' + engine.missed, 26, 62);

        // effort meter (right side)
        const mx = this.w - 44, mtop = this.areaTop + 10, mbot = this.groundY - 10, mh = mbot - mtop, mw = 20;
        roundRect(ctx, mx - 3, mtop - 24, mw + 6, mh + 40, 8, 'rgba(10,20,40,0.45)');
        ctx.fillStyle = '#eef'; ctx.font = '11px "Segoe UI", system-ui, sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('EMG', mx + mw / 2, mtop - 20);
        // track
        roundRect(ctx, mx, mtop, mw, mh, 6, 'rgba(255,255,255,0.18)');
        // reach band
        const b = engine.band();
        const by1 = mtop + (1 - b.high) * mh, by2 = mtop + (1 - b.low) * mh;
        ctx.fillStyle = 'rgba(120,200,255,0.30)'; ctx.fillRect(mx, by1, mw, by2 - by1);
        // fill = current control
        const lv = engine.plane.y;
        const fy = mtop + (1 - lv) * mh;
        const fg = ctx.createLinearGradient(0, mbot, 0, mtop); fg.addColorStop(0, '#4fd27a'); fg.addColorStop(1, '#ffd34f');
        ctx.fillStyle = fg; ctx.fillRect(mx, fy, mw, mbot - fy);
        // next ring target marker
        const next = engine.rings.find(r => !r.resolved && r.x >= engine.gateX());
        if (next) { const ty = mtop + (1 - next.y) * mh; ctx.fillStyle = '#ff5a5a'; ctx.fillRect(mx - 4, ty - 1.5, mw + 8, 3); }
        ctx.textAlign = 'left';
    }
}

// ---------- offscreen builders ----------
function offscreen(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }

function silhouette(width, height, baseY, layers) {
    const c = offscreen(width, height), ctx = c.getContext('2d');
    for (const [color, amp, steps, rough] of layers) {
        const H = (baseY) * amp, seg = width / steps;
        ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(0, baseY);
        const ys = [];
        for (let i = 0; i <= steps; i++) ys.push(i === 0 || i === steps ? baseY - H * 0.1 : baseY - H * (0.4 + Math.random() * 0.6) - (Math.random() < 0.5 ? H * rough : 0));
        ctx.lineTo(0, ys[0]);
        for (let i = 1; i <= steps; i++) { const x0 = (i - 1) * seg, x1 = i * seg; ctx.quadraticCurveTo((x0 + x1) / 2, Math.min(ys[i - 1], ys[i]) - H * 0.15, x1, ys[i]); }
        ctx.lineTo(width, baseY); ctx.closePath(); ctx.fill();
    }
    return c;
}

function makeGround(w, h) {
    const c = offscreen(w, h), ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 0, h); g.addColorStop(0, '#6fb95a'); g.addColorStop(0.2, '#5aa84a'); g.addColorStop(1, '#3f7d38');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(255,255,255,0.08)'; ctx.fillRect(0, 0, w, 3);
    // mown stripes
    ctx.strokeStyle = 'rgba(30,70,30,0.25)'; ctx.lineWidth = 2;
    for (let x = 0; x < w; x += 46) { ctx.beginPath(); ctx.moveTo(x, 10); ctx.lineTo(x - 18, h); ctx.stroke(); }
    // tufts
    ctx.strokeStyle = 'rgba(40,90,40,0.5)';
    for (let i = 0; i < 40; i++) { const x = Math.random() * w, y = 8 + Math.random() * (h - 10); ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + 2, y - 4); ctx.moveTo(x, y); ctx.lineTo(x - 2, y - 4); ctx.stroke(); }
    return c;
}

function makeCloud(w, h) {
    const c = offscreen(w, h), ctx = c.getContext('2d');
    const blobs = 6;
    for (let i = 0; i < blobs; i++) {
        const cxv = w * (0.2 + 0.6 * (i / blobs)) + (Math.random() - 0.5) * 20;
        const cyv = h * (0.5 + (Math.random() - 0.5) * 0.3), r = h * (0.3 + Math.random() * 0.25);
        const g = ctx.createRadialGradient(cxv, cyv, r * 0.2, cxv, cyv, r);
        g.addColorStop(0, 'rgba(255,255,255,0.95)'); g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cxv, cyv, r, 0, 7); ctx.fill();
    }
    return c;
}

function roundRect(ctx, x, y, w, h, r, fill) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
}
