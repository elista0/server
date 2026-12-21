// bigGraph.js - big graph of a channel, same hook as BigGraph.h in the MFC app:
//   onBigGraphShow(info) -> handle (null = could not create it)
//   onBigGraphData(handle, info, samples, count)   every aligned read while open
//   onBigGraphHide(handle, info)                    unticked / released / closed
// info = { parent, sensor, channel, index, sampleRate, unit }
// Replace the three functions to use another graph component. The built-in one shows the raw
// signal and its RMS over the last 5 s and the spectrum (FFT) of the last second, autoscaled.

const HISTORY_S = 5;

export function onBigGraphShow(info) {
    try { return new BigGraphWindow(info); }
    catch (e) { console.error(e); return null; }
}
export function onBigGraphData(handle, info, samples, count) { if (handle) handle.push(samples, count); }
export function onBigGraphHide(handle) { if (handle) handle.destroy(); }

let cascade = 0;

class BigGraphWindow {
    constructor(info) {
        this.info = info;
        this.rate = info.sampleRate;
        this.cap = Math.max(16, this.rate * HISTORY_S);
        this.data = new Float32Array(this.cap);
        this.rms = new Float32Array(this.cap);
        this.pos = 0; this.count = 0;
        this.rmsWin = Math.max(1, Math.floor(this.rate / 2));        // RMS window: half a second
        this.sq = new Float64Array(this.rmsWin); this.sqPos = 0; this.sqSum = 0; this.sqN = 0;
        this.show = { raw: true, rms: true, fft: true, auto: true };
        this.scale = null;
        this.dirty = true;
        this.onClose = null;                                         // set by the monitor
        this.build();
        this.loop = () => { if (this.destroyed) return; this.render(); requestAnimationFrame(this.loop); };
        requestAnimationFrame(this.loop);
    }
    build() {
        const off = 30 * (cascade++ % 8);
        const w = document.createElement('div');
        w.className = 'bg-win';
        w.style.left = (100 + off) + 'px'; w.style.top = (100 + off) + 'px';
        const title = `${this.info.sensor} ${this.info.channel}${this.info.unit ? ' (' + this.info.unit + ')' : ''}`;
        w.innerHTML = `<div class="bg-title"><b></b><span class="muted">${this.rate} Hz</span>
            <span class="bg-tools">
              <label><input type="checkbox" data-k="raw" checked>Raw</label>
              <label><input type="checkbox" data-k="rms" checked>RMS</label>
              <label><input type="checkbox" data-k="fft" checked>FFT</label>
              <label><input type="checkbox" data-k="auto" checked>Auto</label>
              <button class="bg-close" title="Close">×</button></span></div>
            <div class="bg-canvas-host"><canvas></canvas></div><div class="bg-readout"></div>`;
        w.querySelector('b').textContent = title;
        (this.info.parent || document.getElementById('graphLayer') || document.body).appendChild(w);
        this.win = w;
        this.canvas = w.querySelector('canvas');
        this.ctx = this.canvas.getContext('2d');
        this.readout = w.querySelector('.bg-readout');
        w.querySelectorAll('input[data-k]').forEach(cb => cb.addEventListener('change', () => {
            this.show[cb.dataset.k] = cb.checked;
            if (cb.dataset.k === 'auto' && !cb.checked) this.scale = this.lastRange;   // freeze the current scale
            this.dirty = true;
        }));
        w.querySelector('.bg-close').addEventListener('click', () => { if (this.onClose) this.onClose(); else this.destroy(); });
        // drag by the title bar, bring to front on click
        const bar = w.querySelector('.bg-title');
        bar.addEventListener('pointerdown', (e) => {
            if (e.target.closest('input,button,label')) return;
            const sx = e.clientX - w.offsetLeft, sy = e.clientY - w.offsetTop;
            const move = (m) => { w.style.left = (m.clientX - sx) + 'px'; w.style.top = Math.max(0, m.clientY - sy) + 'px'; };
            const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
            window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
        });
        w.addEventListener('pointerdown', () => { w.style.zIndex = String(++BigGraphWindow.z); });
        w.style.zIndex = String(++BigGraphWindow.z);
        new ResizeObserver(() => { this.dirty = true; }).observe(w);
    }
    push(samples, count) {
        for (let i = 0; i < count; ++i) {
            const v = samples[i];
            this.sqSum += v * v - this.sq[this.sqPos];
            this.sq[this.sqPos] = v * v;
            this.sqPos = (this.sqPos + 1) % this.rmsWin;
            if (this.sqN < this.rmsWin) this.sqN++;
            this.data[this.pos] = v;
            this.rms[this.pos] = Math.sqrt(Math.max(0, this.sqSum) / this.sqN);
            this.pos = (this.pos + 1) % this.cap;
        }
        this.count = Math.min(this.cap, this.count + count);
        this.dirty = true;
    }
    at(arr, i) { return arr[(this.pos + this.cap - this.count + i) % this.cap]; }
    destroy() { this.destroyed = true; if (this.win) this.win.remove(); this.win = null; }

    render() {
        if (!this.dirty || !this.win) return;
        this.dirty = false;
        const host = this.canvas.parentElement.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
        if (this.canvas.width !== Math.round(host.width * dpr) || this.canvas.height !== Math.round(host.height * dpr)) {
            this.canvas.width = Math.round(host.width * dpr); this.canvas.height = Math.round(host.height * dpr);
        }
        const ctx = this.ctx, W = host.width, H = host.height;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, W, H);
        ctx.font = '11px "Segoe UI", system-ui, sans-serif';
        const fftH = this.show.fft ? Math.round(H * 0.38) : 0;
        this.drawTime(ctx, 52, 8, W - 60, H - fftH - (fftH ? 34 : 26));
        if (fftH) this.drawFft(ctx, 52, H - fftH - 6, W - 60, fftH - 18);
    }
    axis(ctx, x, y, w, h, lo, hi, xLabels) {
        ctx.strokeStyle = '#e6e6e6'; ctx.fillStyle = '#6e6e6e'; ctx.lineWidth = 1; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
        for (let k = 0; k <= 4; ++k) {
            const yy = Math.round(y + h - k * h / 4) + 0.5, v = lo + (hi - lo) * k / 4;
            ctx.beginPath(); ctx.moveTo(x, yy); ctx.lineTo(x + w, yy); ctx.stroke();
            ctx.fillText(fmt(v), x - 6, yy);
        }
        ctx.textAlign = 'center'; ctx.textBaseline = 'top';
        for (const [fx, label] of xLabels) { ctx.textAlign = fx === 0 ? 'left' : fx === 1 ? 'right' : 'center'; ctx.fillText(label, x + fx * w, y + h + 4); }
        ctx.strokeStyle = '#cfcfcf'; ctx.strokeRect(x + 0.5, y + 0.5, w, h);
    }
    drawTime(ctx, x, y, w, h) {
        const n = this.count;
        let lo = Infinity, hi = -Infinity, sum = 0;
        for (let i = 0; i < n; ++i) { const v = this.at(this.data, i); if (v < lo) lo = v; if (v > hi) hi = v; sum += v; }
        const mean = n ? sum / n : 0, min = lo, max = hi;
        if (!(hi > lo)) { lo = (isFinite(lo) ? lo : 0) - 1; hi = (isFinite(hi) ? hi : 0) + 1; }
        const pad = (hi - lo) * 0.05; lo -= pad; hi += pad;
        this.lastRange = [lo, hi];
        if (!this.show.auto && this.scale) [lo, hi] = this.scale;
        const labels = []; for (let s = 0; s <= HISTORY_S; ++s) labels.push([s / HISTORY_S, s === HISTORY_S ? 'now' : `-${HISTORY_S - s} s`]);
        this.axis(ctx, x, y, w, h, lo, hi, labels);
        ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
        const Y = (v) => y + h - (v - lo) / (hi - lo) * h;
        const x0 = x + w - w * n / this.cap;
        const trace = (arr, color, width) => {
            ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath();
            const cols = Math.max(2, Math.floor(w * n / this.cap));
            if (n <= cols) for (let i = 0; i < n; ++i) { const xx = x0 + (i / (n - 1 || 1)) * (w * n / this.cap), yy = Y(this.at(arr, i)); i ? ctx.lineTo(xx, yy) : ctx.moveTo(xx, yy); }
            else for (let c = 0; c < cols; ++c) {
                const i0 = Math.floor(c * n / cols), i1 = Math.max(i0 + 1, Math.floor((c + 1) * n / cols));
                let mn = Infinity, mx = -Infinity;
                for (let i = i0; i < i1; ++i) { const v = this.at(arr, i); if (v < mn) mn = v; if (v > mx) mx = v; }
                const xx = x0 + c + 0.5;
                c ? ctx.lineTo(xx, Y(mn)) : ctx.moveTo(xx, Y(mn)); ctx.lineTo(xx, Y(mx));
            }
            ctx.stroke();
        };
        if (this.show.raw && n > 1) trace(this.data, '#0067c0', 1);
        if (this.show.rms && n > 1) trace(this.rms, '#c42b1c', 1.5);
        ctx.restore();
        const rms = n ? this.at(this.rms, n - 1) : 0, last = n ? this.at(this.data, n - 1) : 0;
        this.readout.textContent = n ? `last ${fmt(last)}   min ${fmt(min)}   max ${fmt(max)}   mean ${fmt(mean)}   RMS(0.5 s) ${fmt(rms)}   ${this.peakText || ''}` : 'waiting for data…';
    }
    drawFft(ctx, x, y, w, h) {
        let N = 1; while (N * 2 <= Math.min(this.count, this.rate)) N *= 2;       // last second, power of 2
        const nyq = this.rate / 2;
        const labels = [0, 0.25, 0.5, 0.75, 1].map(f => [f, `${Math.round(f * nyq)} Hz`]);
        if (N < 16) { this.axis(ctx, x, y, w, h, 0, 1, labels); return; }
        const re = new Float64Array(N), im = new Float64Array(N);
        let mean = 0; for (let i = 0; i < N; ++i) mean += this.at(this.data, this.count - N + i); mean /= N;
        for (let i = 0; i < N; ++i) re[i] = (this.at(this.data, this.count - N + i) - mean) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
        fft(re, im);
        const bins = N / 2, mag = new Float64Array(bins);
        let peak = 0, peakBin = 1;
        for (let k = 1; k < bins; ++k) { mag[k] = Math.hypot(re[k], im[k]) * 4 / N; if (mag[k] > peak) { peak = mag[k]; peakBin = k; } }
        this.peakText = `FFT peak ${fmt(peakBin * this.rate / N)} Hz`;
        const top = peak > 0 ? peak * 1.1 : 1;
        this.axis(ctx, x, y, w, h, 0, top, labels);
        ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
        ctx.beginPath(); ctx.moveTo(x, y + h);
        const cols = Math.floor(w);
        for (let c = 0; c < cols; ++c) {
            const k0 = Math.floor(c * bins / cols), k1 = Math.max(k0 + 1, Math.floor((c + 1) * bins / cols));
            let m = 0; for (let k = k0; k < k1; ++k) m = Math.max(m, mag[k]);
            ctx.lineTo(x + c + 0.5, y + h - m / top * h);
        }
        ctx.lineTo(x + w, y + h); ctx.closePath();
        ctx.fillStyle = 'rgba(247, 99, 12, 0.25)'; ctx.fill();
        ctx.strokeStyle = '#f7630c'; ctx.lineWidth = 1; ctx.stroke();
        ctx.restore();
    }
}
BigGraphWindow.z = 10;

function fmt(v) {
    if (!isFinite(v)) return '-';
    const a = Math.abs(v);
    return a >= 1000 ? v.toFixed(0) : a >= 10 ? v.toFixed(1) : a >= 0.1 ? v.toFixed(3) : v.toPrecision(3);
}
// in-place radix-2 FFT
function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; ++i) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
        for (let i = 0; i < n; i += len) {
            let cr = 1, ci = 0;
            for (let k = 0; k < len / 2; ++k) {
                const a = i + k, b = a + len / 2;
                const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
                const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
            }
        }
    }
}
