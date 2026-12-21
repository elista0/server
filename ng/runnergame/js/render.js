// render.js - canvas renderer for EMG Runner: parallax scenery, a running character with a jump
// and run-cycle, 3D-ish obstacles (crate / stone / hedge) of random size, ground-contact shadow,
// dust and impact particles and a HUD effort meter. Static scenery layers are built once per
// resize and scrolled by blitting; the runner, obstacles and particles are drawn each frame.

export class Renderer {
    constructor(canvas) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: false });
        this.t = 0;
        this.particles = [];
        this.shake = 0;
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
        this.groundH = Math.round(this.h * 0.18);
        this.groundY = this.h - this.groundH;          // top edge of the ground band (the "floor")
        this.areaTop = Math.round(this.h * 0.06);
        this.vUnit = (this.groundY - this.areaTop) / 1.15;   // normalized height -> px
        this.buildLayers();
    }
    feetY(yn) { return this.groundY - yn * this.vUnit; }     // screen y of a point yn above ground

    buildLayers() {
        const w = this.w, h = this.h;
        this.sky = offscreen(w, h);
        const sc = this.sky.getContext('2d');
        const g = sc.createLinearGradient(0, 0, 0, this.groundY);
        g.addColorStop(0, '#6db8f0'); g.addColorStop(0.55, '#a8d6f5'); g.addColorStop(1, '#dceffb');
        sc.fillStyle = g; sc.fillRect(0, 0, w, h);
        this.mountains = silhouette(w * 2, h, this.groundY, [['#9fb6cf', 0.30, 7, 0.0], ['#b7c8da', 0.22, 11, 0.15]]);
        this.hills = silhouette(w * 2, h, this.groundY + 4, [['#8fc97a', 0.17, 6, 0.0], ['#7bbd68', 0.12, 9, 0.2]]);
        this.ground = makeGround(280, this.groundH);
        this.clouds = [0, 1, 2].map(i => makeCloud(160 + i * 60, 80 + i * 24));
        this.cloudPos = [];
        for (let i = 0; i < 6; i++) this.cloudPos.push({ s: this.clouds[i % 3], x: Math.random() * w * 2, y: this.areaTop + Math.random() * (this.groundY - this.areaTop) * 0.45, p: 0.06 + Math.random() * 0.05, scale: 0.7 + Math.random() * 0.6 });
    }

    draw(engine, emg, dt) {
        this.t += dt;
        const ctx = this.ctx, w = this.w, h = this.h, sx = engine.scrollX;

        ctx.save();
        if (this.shake > 0) { this.shake = Math.max(0, this.shake - dt); const a = this.shake * 10; ctx.translate((Math.random() - 0.5) * a, (Math.random() - 0.5) * a); }

        ctx.drawImage(this.sky, 0, 0);
        this.sun(ctx);
        this.parallaxStrip(ctx, this.mountains, sx * 0.05);
        this.parallaxStrip(ctx, this.hills, sx * 0.14);
        this.drawClouds(ctx, sx);
        this.drawGround(ctx, sx);

        // obstacles behind the runner, then the runner, so near obstacles can overlap its back
        for (const o of engine.obstacles) if (o.x > engine.runnerX()) this.obstacle(ctx, engine, o, dt);
        this.runnerShadow(ctx, engine);
        this.runner(ctx, engine);
        for (const o of engine.obstacles) if (o.x <= engine.runnerX()) this.obstacle(ctx, engine, o, dt);

        // events -> particles / shake
        for (const e of engine.events) this.event(e);
        engine.events.length = 0;
        this.drawParticles(ctx, dt);

        ctx.restore();   // end shake
        this.hud(ctx, engine, emg);
    }

    sun(ctx) {
        const x = this.w * 0.80, y = this.h * 0.18, R = Math.min(this.w, this.h) * 0.07;
        const gl = ctx.createRadialGradient(x, y, R * 0.3, x, y, R * 3.2);
        gl.addColorStop(0, 'rgba(255,250,224,0.95)'); gl.addColorStop(0.2, 'rgba(255,244,190,0.5)'); gl.addColorStop(1, 'rgba(255,244,190,0)');
        ctx.fillStyle = gl; ctx.beginPath(); ctx.arc(x, y, R * 3.2, 0, 7); ctx.fill();
        ctx.fillStyle = '#fff6d0'; ctx.beginPath(); ctx.arc(x, y, R, 0, 7); ctx.fill();
    }
    parallaxStrip(ctx, strip, offset) {
        const W = strip.width, off = ((offset % W) + W) % W;
        ctx.drawImage(strip, -off, 0); ctx.drawImage(strip, W - off, 0);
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
        const tile = this.ground, off = (sx) % tile.width;
        for (let x = -off; x < this.w; x += tile.width) ctx.drawImage(tile, x, this.groundY);
        ctx.fillStyle = 'rgba(70,110,60,0.35)'; ctx.fillRect(0, this.groundY, this.w, 2);
    }

    // ---- obstacle (crate / stone / hedge) ----
    obstacle(ctx, engine, o, dt) {
        if (dt && o.resolved) o.resultT = (o.resultT || 0) + dt;
        const x = o.x, wpx = o.w, hpx = o.h * this.vUnit;
        const top = this.groundY - hpx, bevel = Math.min(14, wpx * 0.35, hpx * 0.4);

        // cast shadow on the ground
        ctx.fillStyle = 'rgba(0,0,0,0.18)';
        ctx.beginPath(); ctx.ellipse(x + wpx * 0.5, this.groundY + 4, wpx * 0.62, 7, 0, 0, 7); ctx.fill();

        let base, dark, light, edge;
        if (o.style === 'stone') { base = '#9aa3ab'; dark = '#6d757d'; light = '#c3c9ce'; edge = '#555b61'; }
        else if (o.style === 'hedge') { base = '#4e9b46'; dark = '#357031'; light = '#73c267'; edge = '#2c5a28'; }
        else { base = '#b9823f'; dark = '#8a5a26'; light = '#d7a35e'; edge = '#6f461d'; }   // crate

        const hit = o.result === 'miss';
        if (hit) { base = '#d1584a'; dark = '#a23327'; light = '#ea7d70'; edge = '#7e241a'; }

        // front face
        const fg = ctx.createLinearGradient(0, top, 0, this.groundY);
        fg.addColorStop(0, light); fg.addColorStop(0.5, base); fg.addColorStop(1, dark);
        ctx.fillStyle = fg; ctx.fillRect(x, top, wpx, hpx);
        // top face (little 3D cap)
        ctx.fillStyle = light;
        ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x + bevel, top - bevel); ctx.lineTo(x + wpx + bevel, top - bevel); ctx.lineTo(x + wpx, top); ctx.closePath(); ctx.fill();
        // right face
        ctx.fillStyle = dark;
        ctx.beginPath(); ctx.moveTo(x + wpx, top); ctx.lineTo(x + wpx + bevel, top - bevel); ctx.lineTo(x + wpx + bevel, this.groundY - bevel); ctx.lineTo(x + wpx, this.groundY); ctx.closePath(); ctx.fill();

        // texture per style
        ctx.strokeStyle = edge; ctx.lineWidth = 2;
        if (o.style === 'crate') {
            ctx.strokeRect(x + 1, top + 1, wpx - 2, hpx - 2);
            ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x + wpx, this.groundY); ctx.moveTo(x + wpx, top); ctx.lineTo(x, this.groundY); ctx.stroke();   // cross planks
        } else if (o.style === 'stone') {
            ctx.globalAlpha = 0.5;
            for (let yy = top + hpx * 0.33; yy < this.groundY - 2; yy += hpx * 0.33) { ctx.beginPath(); ctx.moveTo(x + 1, yy); ctx.lineTo(x + wpx - 1, yy); ctx.stroke(); }
            ctx.beginPath(); ctx.moveTo(x + wpx * 0.5, top + 1); ctx.lineTo(x + wpx * 0.5, top + hpx * 0.33); ctx.stroke();
            ctx.globalAlpha = 1;
        } else { // hedge - leafy dabs
            ctx.fillStyle = 'rgba(255,255,255,0.10)';
            for (let i = 0; i < Math.max(6, wpx * hpx / 500); i++) { const px = x + 3 + Math.random() * (wpx - 6), py = top + 3 + Math.random() * (hpx - 6); ctx.beginPath(); ctx.arc(px, py, 2.5, 0, 7); ctx.fill(); }
            ctx.strokeRect(x + 1, top + 1, wpx - 2, hpx - 2);
        }

        // glow on the next obstacle the runner must clear
        if (!o.resolved && engine.nextObstacle() === o) {
            const pulse = 0.5 + 0.5 * Math.sin(this.t * 6);
            ctx.save(); ctx.strokeStyle = 'rgba(255,230,120,' + (0.4 + 0.4 * pulse) + ')'; ctx.lineWidth = 3;
            ctx.strokeRect(x - 1, top - 1, wpx + 2, hpx + 2); ctx.restore();
        }
        // cleared tick
        if (o.result === 'pass' && o.resultT < 0.6) {
            const a = 1 - o.resultT / 0.6;
            ctx.strokeStyle = 'rgba(120,230,140,' + a + ')'; ctx.lineWidth = 4; ctx.lineCap = 'round';
            const cxv = x + wpx * 0.5, cyv = top - bevel - 12;
            ctx.beginPath(); ctx.moveTo(cxv - 8, cyv); ctx.lineTo(cxv - 2, cyv + 7); ctx.lineTo(cxv + 9, cyv - 7); ctx.stroke();
        }
    }

    // ---- runner's ground shadow ----
    runnerShadow(ctx, engine) {
        const x = engine.runnerX(), yn = engine.runner.y;
        const t = Math.max(0, 1 - yn / 1.1);
        ctx.fillStyle = 'rgba(0,0,0,' + (0.22 * t + 0.05) + ')';
        ctx.beginPath(); ctx.ellipse(x, this.groundY + 3, 22 * (0.5 + 0.5 * t), 7 * (0.5 + 0.5 * t), 0, 0, 7); ctx.fill();
    }

    // ---- the runner (side-view athlete, facing +x) ----
    runner(ctx, engine) {
        const R = engine.runner;
        const x = engine.runnerX(), feet = this.feetY(R.y);
        const S = Math.max(0.85, this.h * 0.14 / 96);    // model ~96px tall
        const air = !R.onGround;
        const crouch = engine.chargeFrac || 0;           // 0..1 while charging a jump
        const p = R.runPhase;

        const tint = R.hitFlash > 0 && Math.floor(R.hitFlash * 20) % 2 === 0;
        const C = {
            skin: '#d99a6b', skinDk: '#b97c4f',
            shirt: tint ? '#e4503f' : '#2f7ed6', shirtDk: tint ? '#b43224' : '#1b5fa8', shirtHi: tint ? '#ff7d6b' : '#63a6e8',
            short: '#28313e', shortHi: '#3a4757',
            shoe: '#eef1f5', shoeDk: '#c2c7d0', sole: '#20232a',
            hair: '#3a2a1d',
        };

        ctx.save();
        ctx.translate(x, feet);
        ctx.scale(S, S);
        const bob = air ? 0 : Math.abs(Math.sin(p)) * 2.2 - 1.1;   // vertical bob while running
        ctx.translate(0, crouch * 9 + bob);
        ctx.rotate((air ? 0.16 : 0.10) + crouch * 0.05);           // forward lean, lean in on charge

        const hip = { x: 0, y: -45 }, sh = { x: -3, y: -74 };

        // limb poses
        let nearLeg, farLeg, nearArm, farArm;
        if (air) {
            const up = Math.max(-1, Math.min(1, R.vy));
            nearLeg = { thigh: 0.72, knee: 0.45 };                        // lead leg: forward, slightly bent
            farLeg = { thigh: -0.52, knee: 1.25 + Math.max(0, up) * 0.2 }; // trail leg: back and tucked up
            nearArm = { up: 0.55, el: 1.15 };                             // near arm forward (balance)
            farArm = { up: -0.85, el: 1.05 };                            // far arm back
        } else {
            const swing = Math.sin(p), swingB = Math.sin(p + Math.PI);
            // knee flexion peaks during the forward swing/recovery (heel comes up behind)
            nearLeg = { thigh: 0.95 * swing, knee: 0.30 + 1.05 * Math.max(0, Math.sin(p + 0.9)) };
            farLeg = { thigh: 0.95 * swingB, knee: 0.30 + 1.05 * Math.max(0, Math.sin(p + Math.PI + 0.9)) };
            nearArm = { up: 0.72 * swingB, el: 1.05 + 0.15 * Math.max(0, swingB) };  // arms opposite legs
            farArm = { up: 0.72 * swing, el: 1.05 + 0.15 * Math.max(0, swing) };
        }

        // draw back-to-front: far arm, far leg, torso, head, near leg, near arm
        this.arm2(ctx, sh, farArm, C.shirtDk, C.skinDk);
        this.leg2(ctx, hip, farLeg, C.shortHi, C.skinDk, C.shoeDk, C.sole);
        this.torso(ctx, sh, hip, C);
        this.head(ctx, sh, C);
        this.leg2(ctx, hip, nearLeg, C.short, C.skin, C.shoe, C.sole);
        this.arm2(ctx, sh, nearArm, C.shirt, C.skin);

        ctx.restore();
    }

    // shaded "cylinder" between two points (rounded caps + a highlight stripe down one side)
    capsule(ctx, x1, y1, x2, y2, w, fill, hi) {
        ctx.lineCap = 'round';
        ctx.strokeStyle = fill; ctx.lineWidth = w;
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
        if (hi) {
            let nx = y2 - y1, ny = -(x2 - x1); const nl = Math.hypot(nx, ny) || 1; nx /= nl; ny /= nl;
            const o = w * 0.22;
            ctx.strokeStyle = hi; ctx.lineWidth = w * 0.4;
            ctx.beginPath(); ctx.moveTo(x1 + nx * o, y1 + ny * o); ctx.lineTo(x2 + nx * o, y2 + ny * o); ctx.stroke();
        }
    }
    // two-segment leg: thigh (shorts) + shin (skin) + shoe, from the hip
    leg2(ctx, hip, pose, pantColor, skinColor, shoeColor, soleColor) {
        const TH = 23, SH = 22;
        const kx = hip.x + Math.sin(pose.thigh) * TH, ky = hip.y + Math.cos(pose.thigh) * TH;
        const sa = pose.thigh - pose.knee;      // knee flexes backward: shin folds behind the thigh
        const ax = kx + Math.sin(sa) * SH, ay = ky + Math.cos(sa) * SH;
        this.capsule(ctx, hip.x, hip.y, kx, ky, 13, pantColor, lighten(pantColor, 0.18));   // thigh
        this.capsule(ctx, kx, ky, ax, ay, 9.5, skinColor, lighten(skinColor, 0.18));        // calf
        // shoe pointing forward (+x)
        ctx.save(); ctx.translate(ax, ay);
        ctx.fillStyle = shoeColor; roundRectPath(ctx, -4, -4, 15, 7, 3); ctx.fill();
        ctx.fillStyle = lighten(shoeColor, 0.3); roundRectPath(ctx, -3, -4, 13, 2.5, 1.5); ctx.fill();
        ctx.fillStyle = soleColor; roundRectPath(ctx, -4, 1.5, 16, 3, 1.5); ctx.fill();
        ctx.restore();
    }
    // two-segment arm: upper (sleeve) + forearm (skin) + hand, from the shoulder
    arm2(ctx, sh, pose, sleeveColor, skinColor) {
        const UA = 15, FA = 14;
        const ex = sh.x + Math.sin(pose.up) * UA, ey = sh.y + Math.cos(pose.up) * UA;
        const fa = pose.up + pose.el;
        const hx = ex + Math.sin(fa) * FA, hy = ey + Math.cos(fa) * FA;
        this.capsule(ctx, sh.x, sh.y, ex, ey, 9, sleeveColor, lighten(sleeveColor, 0.18));   // upper arm (sleeve)
        this.capsule(ctx, ex, ey, hx, hy, 7.5, skinColor, lighten(skinColor, 0.18));         // forearm
        ctx.fillStyle = skinColor; ctx.beginPath(); ctx.arc(hx, hy, 4.2, 0, 7); ctx.fill();  // fist
    }
    // tapered torso from shoulders to hips, with jersey shading
    torso(ctx, sh, hip, C) {
        const g = ctx.createLinearGradient(0, sh.y, 0, hip.y + 6);
        g.addColorStop(0, C.shirtHi); g.addColorStop(0.35, C.shirt); g.addColorStop(1, C.shirtDk);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.moveTo(sh.x - 11, sh.y + 3);
        ctx.quadraticCurveTo(sh.x - 13, (sh.y + hip.y) / 2, hip.x - 8.5, hip.y + 2);     // back
        ctx.quadraticCurveTo(hip.x, hip.y + 7, hip.x + 8.5, hip.y + 2);                  // hips
        ctx.quadraticCurveTo(sh.x + 14, (sh.y + hip.y) / 2, sh.x + 12, sh.y + 3);        // chest (front)
        ctx.quadraticCurveTo(sh.x + 2, sh.y - 3, sh.x - 11, sh.y + 3);                   // shoulders
        ctx.closePath(); ctx.fill();
        // front highlight + waistband
        ctx.fillStyle = 'rgba(255,255,255,0.14)';
        ctx.beginPath(); ctx.moveTo(sh.x + 7, sh.y + 4); ctx.quadraticCurveTo(sh.x + 9, (sh.y + hip.y) / 2, hip.x + 5, hip.y); ctx.lineTo(hip.x + 1, hip.y); ctx.quadraticCurveTo(sh.x + 4, (sh.y + hip.y) / 2, sh.x + 3, sh.y + 5); ctx.closePath(); ctx.fill();
        ctx.fillStyle = C.short; roundRect(ctx, hip.x - 9, hip.y - 3, 18, 7, 3, C.short);
    }
    // profile head facing +x: neck, head, hair, ear, nose, eye
    head(ctx, sh, C) {
        this.capsule(ctx, sh.x + 1, sh.y + 2, sh.x + 3, sh.y - 7, 7.5, C.skinDk, C.skin);   // neck
        const hc = { x: sh.x + 4, y: sh.y - 17 }, r = 9.5;
        ctx.fillStyle = C.skin; ctx.beginPath(); ctx.arc(hc.x, hc.y, r, 0, 7); ctx.fill();
        ctx.fillStyle = C.skinDk; ctx.beginPath(); ctx.arc(hc.x - 1.5, hc.y + 1.5, r, Math.PI * 0.15, Math.PI * 0.95); ctx.fill();   // jaw shade
        ctx.fillStyle = C.skin; ctx.beginPath(); ctx.moveTo(hc.x + r - 2, hc.y - 1); ctx.lineTo(hc.x + r + 3, hc.y + 1.5); ctx.lineTo(hc.x + r - 2, hc.y + 3.5); ctx.closePath(); ctx.fill();  // nose
        ctx.fillStyle = C.hair; ctx.beginPath(); ctx.arc(hc.x, hc.y, r + 1, Math.PI * 0.88, Math.PI * 2.08); ctx.fill();   // hair cap
        ctx.beginPath(); ctx.moveTo(hc.x - r, hc.y - 2); ctx.quadraticCurveTo(hc.x - r - 2, hc.y + 5, hc.x - r + 3, hc.y + 6); ctx.lineTo(hc.x - r + 3, hc.y - 2); ctx.closePath(); ctx.fill();  // sideburn
        ctx.fillStyle = C.skinDk; ctx.beginPath(); ctx.arc(hc.x - 3, hc.y + 1, 2, 0, 7); ctx.fill();   // ear
        ctx.fillStyle = '#241b14'; ctx.beginPath(); ctx.arc(hc.x + 4.5, hc.y - 1, 1.5, 0, 7); ctx.fill();   // eye
    }

    // ---- particles ----
    event(e) {
        if (e.kind === 'land' || e.kind === 'jump') this.dust(e.x, this.groundY, e.kind === 'land' ? 10 : 6);
        else if (e.kind === 'pass') this.burst('pass', e.x, this.feetY(e.y) - 10);
        else if (e.kind === 'miss' || e.kind === 'bump') { this.burst('miss', e.x, this.feetY(Math.max(e.y, 0.1))); this.shake = Math.max(this.shake, 0.25); }
    }
    dust(x, y, n) {
        for (let i = 0; i < n; i++) { const a = Math.PI + (Math.random() - 0.5) * 1.6, sp = 30 + Math.random() * 90; this.particles.push({ x: x - 10 + Math.random() * 20, y: y - 2, vx: Math.cos(a) * sp, vy: -Math.random() * 60, life: 0.4 + Math.random() * 0.3, age: 0, size: 2 + Math.random() * 3, color: 'rgba(170,150,120,0.8)', grav: 120 }); }
    }
    burst(kind, x, y) {
        const n = kind === 'pass' ? 16 : 14;
        for (let i = 0; i < n; i++) { const a = Math.random() * 7, sp = 50 + Math.random() * 170; this.particles.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 40, life: 0.5 + Math.random() * 0.5, age: 0, size: 2 + Math.random() * 3, color: kind === 'pass' ? (Math.random() < 0.5 ? '#9af7b0' : '#ffe27a') : '#ff8b7a', grav: 240 }); }
        if (this.particles.length > 260) this.particles.splice(0, this.particles.length - 260);
    }
    drawParticles(ctx, dt) {
        for (const p of this.particles) { p.age += dt; p.vy += (p.grav || 220) * dt; p.x += p.vx * dt; p.y += p.vy * dt; }
        this.particles = this.particles.filter(p => p.age < p.life);
        for (const p of this.particles) { ctx.globalAlpha = Math.max(0, 1 - p.age / p.life); ctx.fillStyle = p.color; ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, 7); ctx.fill(); }
        ctx.globalAlpha = 1;
    }

    // ---- HUD ----
    hud(ctx, engine, emg) {
        ctx.font = '600 20px "Segoe UI", system-ui, sans-serif'; ctx.textBaseline = 'top'; ctx.textAlign = 'left';
        roundRect(ctx, 14, 12, 158, 64, 10, 'rgba(10,20,40,0.55)');
        ctx.fillStyle = '#fff'; ctx.fillText('Score ' + engine.passed, 26, 20);
        ctx.font = '13px "Segoe UI", system-ui, sans-serif'; ctx.fillStyle = '#cfe0f5';
        ctx.fillText('streak ' + engine.streak + '  ·  best ' + engine.best, 26, 48);
        ctx.fillText('missed ' + engine.missed, 26, 62);

        // effort meter (right): live EMG level, jump threshold, next-obstacle target
        const mx = this.w - 44, mtop = this.areaTop + 10, mbot = this.groundY - 10, mh = mbot - mtop, mw = 20;
        roundRect(ctx, mx - 3, mtop - 24, mw + 6, mh + 40, 8, 'rgba(10,20,40,0.45)');
        ctx.fillStyle = '#eef'; ctx.font = '11px "Segoe UI", system-ui, sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('EMG', mx + mw / 2, mtop - 20);
        roundRect(ctx, mx, mtop, mw, mh, 6, 'rgba(255,255,255,0.18)');
        const b = engine.band();
        // band of effort you may need (jump threshold .. clear the ceiling)
        const yA = mtop + (1 - b.high) * mh, yB = mtop + (1 - b.jump) * mh;
        ctx.fillStyle = 'rgba(120,200,255,0.28)'; ctx.fillRect(mx, yA, mw, yB - yA);
        // live level fill
        const lv = emg.level();
        const fy = mtop + (1 - lv) * mh;
        const fg = ctx.createLinearGradient(0, mbot, 0, mtop); fg.addColorStop(0, '#4fd27a'); fg.addColorStop(1, '#ffd34f');
        ctx.fillStyle = fg; ctx.fillRect(mx, fy, mw, mbot - fy);
        // jump-threshold line
        const jy = mtop + (1 - b.jump) * mh; ctx.strokeStyle = 'rgba(255,255,255,0.7)'; ctx.setLineDash([4, 3]); ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(mx, jy); ctx.lineTo(mx + mw, jy); ctx.stroke(); ctx.setLineDash([]);
        // next obstacle target marker
        const next = engine.nextObstacle();
        if (next) { const ty = mtop + (1 - engine.requiredStrength(next.h)) * mh; ctx.fillStyle = '#ff5a5a'; ctx.fillRect(mx - 4, ty - 1.5, mw + 8, 3); }
        ctx.textAlign = 'left';
    }
}

// ---------- offscreen builders ----------
function offscreen(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }

function silhouette(width, height, baseY, layers) {
    const c = offscreen(width, height), ctx = c.getContext('2d');
    for (const [color, amp, steps, rough] of layers) {
        const H = baseY * amp, seg = width / steps;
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
    const g = ctx.createLinearGradient(0, 0, 0, h); g.addColorStop(0, '#caa36a'); g.addColorStop(0.16, '#b98f55'); g.addColorStop(1, '#8c6a3c');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    // grass lip on top
    ctx.fillStyle = '#5aa84a'; ctx.fillRect(0, 0, w, 6);
    ctx.fillStyle = '#4b9340'; for (let x = 0; x < w; x += 7) { ctx.beginPath(); ctx.moveTo(x, 6); ctx.lineTo(x + 2, 1); ctx.lineTo(x + 4, 6); ctx.fill(); }
    // track speckle / pebbles
    ctx.fillStyle = 'rgba(80,58,30,0.5)'; for (let i = 0; i < 70; i++) { const x = Math.random() * w, y = 10 + Math.random() * (h - 12); ctx.beginPath(); ctx.arc(x, y, Math.random() * 1.6 + 0.4, 0, 7); ctx.fill(); }
    ctx.fillStyle = 'rgba(255,255,255,0.05)'; ctx.fillRect(0, 7, w, 2);
    return c;
}

function makeCloud(w, h) {
    const c = offscreen(w, h), ctx = c.getContext('2d');
    for (let i = 0; i < 6; i++) {
        const cxv = w * (0.2 + 0.6 * (i / 6)) + (Math.random() - 0.5) * 20;
        const cyv = h * (0.5 + (Math.random() - 0.5) * 0.3), r = h * (0.3 + Math.random() * 0.25);
        const g = ctx.createRadialGradient(cxv, cyv, r * 0.2, cxv, cyv, r);
        g.addColorStop(0, 'rgba(255,255,255,0.95)'); g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cxv, cyv, r, 0, 7); ctx.fill();
    }
    return c;
}

function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function roundRect(ctx, x, y, w, h, r, fill) { roundRectPath(ctx, x, y, w, h, r); if (fill) { ctx.fillStyle = fill; ctx.fill(); } }

// mix a #rrggbb colour toward white by f (0..1) -> 'rgb(...)'
function lighten(hex, f) {
    if (hex[0] !== '#') return hex;
    const n = parseInt(hex.slice(1), 16);
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    r = Math.round(r + (255 - r) * f); g = Math.round(g + (255 - g) * f); b = Math.round(b + (255 - b) * f);
    return 'rgb(' + r + ',' + g + ',' + b + ')';
}
