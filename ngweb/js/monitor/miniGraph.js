// miniGraph.js - last second of a channel (MiniGraph.cpp): ring buffer + autoscaled trace points
export class MiniGraph {
    constructor(capacity) { this.reset(capacity); }
    reset(capacity) { this.data = new Float32Array(Math.max(1, capacity | 0)); this.pos = 0; this.count = 0; }
    clear() { this.pos = 0; this.count = 0; }
    at(i) { const n = this.data.length; return this.data[(this.pos + n - this.count + i) % n]; }
    push(samples, count) {
        const cap = this.data.length;
        let start = 0;
        if (count > cap) { start = count - cap; count = cap; }
        for (let i = 0; i < count; ++i) { this.data[this.pos] = samples[start + i]; this.pos = (this.pos + 1) % cap; }
        this.count = Math.min(cap, this.count + count);
    }
    // Draws the trace into ctx inside the box. Newest sample at the right edge, fixed 1 s axis;
    // with more samples than pixels, min and max of each pixel column (bursts are never lost).
    draw(ctx, left, top, width, height) {
        if (this.count < 2 || width < 4 || height < 4) return;
        let lo = Infinity, hi = -Infinity;
        for (let i = 0; i < this.count; ++i) { const v = this.at(i); if (v < lo) lo = v; if (v > hi) hi = v; }
        if (!(hi > lo)) { lo -= 1; hi += 1; }
        const scale = (height - 1) / (hi - lo), bottom = top + height - 0.5;
        const Y = (v) => bottom - (v - lo) * scale;
        const w = Math.max(2, width * this.count / this.data.length), x0 = left + width - w;
        const cols = Math.max(2, Math.floor(w));
        ctx.beginPath();
        if (this.count <= cols) {
            const dx = (w - 1) / (this.count - 1);
            for (let i = 0; i < this.count; ++i) { const x = x0 + dx * i + 0.5, y = Y(this.at(i)); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
        }
        else {
            let lastY = 0;
            for (let c = 0; c < cols; ++c) {
                let i0 = Math.floor(c * this.count / cols), i1 = Math.floor((c + 1) * this.count / cols);
                if (i1 <= i0) i1 = i0 + 1;
                let mn = this.at(i0), mx = mn;
                for (let i = i0 + 1; i < i1; ++i) { const v = this.at(i); if (v < mn) mn = v; if (v > mx) mx = v; }
                let ya = Y(mn), yb = Y(mx);
                if (c > 0 && Math.abs(lastY - yb) < Math.abs(lastY - ya)) [ya, yb] = [yb, ya];
                const x = x0 + c + 0.5;
                c ? ctx.lineTo(x, ya) : ctx.moveTo(x, ya);
                ctx.lineTo(x, yb);
                lastY = yb;
            }
        }
        ctx.stroke();
    }
}
