// channelView.js - the "Connected channels" table drawn on one canvas (ChannelView.cpp):
// header, checkbox, text columns and a 1 s trace per row, only the visible rows, one pass.
export const COLS = [
    { key: 'graph', title: 'Graph', w: 52 }, { key: 'sensor', title: 'Sensor', w: 100 },
    { key: 'channel', title: 'Channel', w: 66 }, { key: 'index', title: '#', w: 30, right: true },
    { key: 'hz', title: 'Hz', w: 54, right: true }, { key: 'samples', title: 'Samples', w: 86, right: true },
    { key: 'read', title: 'Read s', w: 70, right: true }, { key: 'buffer', title: 'Buffer ms', w: 76, right: true },
    { key: 'dt', title: 'dt', w: 84, right: true }, { key: 'last', title: 'Last value', w: 100, right: true },
    { key: 'mini', title: 'Last 1 s', w: 160 },
];
const ROW_H = 32, HEAD_H = 26, PAD = 6;

export class ChannelView {
    // source: { rowCount(), rowText(row, key), rowChecked(row), rowGraph(row), rowCheckClicked(row) }
    constructor(canvas, source) {
        this.canvas = canvas;
        this.source = source;
        this.ctx = canvas.getContext('2d');
        this.scroll = 0;
        this.dirty = true;
        new ResizeObserver(() => { this.resize(); this.redraw(); }).observe(canvas.parentElement);
        canvas.addEventListener('wheel', (e) => { this.setScroll(this.scroll + e.deltaY); e.preventDefault(); }, { passive: false });
        canvas.addEventListener('mousedown', (e) => this.onClick(e));
        this.resize();
    }
    resize() {
        const r = this.canvas.parentElement.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
        this.w = r.width; this.h = r.height;
        this.canvas.width = Math.round(r.width * dpr); this.canvas.height = Math.round(r.height * dpr);
        this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.setScroll(this.scroll);
    }
    redraw() { this.dirty = true; }
    rowsChanged() { this.setScroll(this.scroll); this.redraw(); }
    setScroll(v) {
        const max = Math.max(0, this.source.rowCount() * ROW_H - (this.h - HEAD_H));
        this.scroll = Math.max(0, Math.min(max, v));
        this.dirty = true;
    }
    columns() {
        let x = 0;
        const out = COLS.map(c => { const o = { ...c, left: x, right: x + c.w }; x += c.w; return o; });
        out[out.length - 1].right = Math.max(out[out.length - 1].right, this.w);
        return out;
    }
    onClick(e) {
        const r = this.canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
        if (y < HEAD_H) return;
        const row = Math.floor((y - HEAD_H + this.scroll) / ROW_H);
        if (row < 0 || row >= this.source.rowCount()) return;
        if (x < COLS[0].w) { this.source.rowCheckClicked(row); this.redraw(); }
    }
    // call from requestAnimationFrame
    render() {
        if (!this.dirty) return;
        this.dirty = false;
        const ctx = this.ctx, cols = this.columns(), rows = this.source.rowCount();
        ctx.clearRect(0, 0, this.w, this.h);
        ctx.font = '13px "Segoe UI", system-ui, sans-serif';
        ctx.textBaseline = 'middle';
        const first = Math.floor(this.scroll / ROW_H);
        for (let row = first; row < rows; ++row) {
            const top = HEAD_H + row * ROW_H - this.scroll;
            if (top >= this.h) break;
            const mid = top + ROW_H / 2;
            if (row & 1) { ctx.fillStyle = '#fafafa'; ctx.fillRect(0, top, this.w, ROW_H); }
            ctx.fillStyle = '#ededed'; ctx.fillRect(0, top + ROW_H - 1, this.w, 1);
            // checkbox
            const bx = cols[0].left + 12, by = top + (ROW_H - 14) / 2;
            if (this.source.rowChecked(row)) {
                ctx.fillStyle = '#0067c0'; ctx.fillRect(bx, by, 14, 14);
                ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
                ctx.beginPath(); ctx.moveTo(bx + 3, by + 7.5); ctx.lineTo(bx + 6, by + 10.5); ctx.lineTo(bx + 11, by + 4); ctx.stroke();
            } else {
                ctx.fillStyle = '#fff'; ctx.fillRect(bx, by, 14, 14);
                ctx.strokeStyle = '#8a8a8a'; ctx.lineWidth = 1; ctx.strokeRect(bx + 0.5, by + 0.5, 13, 13);
            }
            // text
            for (let c = 1; c < cols.length - 1; ++c) {
                const col = cols[c];
                ctx.font = (col.key === 'sensor' ? '600 ' : '') + '13px "Segoe UI", system-ui, sans-serif';
                ctx.fillStyle = col.key === 'index' ? '#5c5c5c' : '#1b1b1b';
                ctx.textAlign = col.right ? 'right' : 'left';
                const text = this.source.rowText(row, col.key);
                ctx.save();
                ctx.beginPath(); ctx.rect(col.left, top, col.right - col.left, ROW_H); ctx.clip();
                ctx.fillText(text, col.right ? col.right - PAD : col.left + PAD, mid);
                ctx.restore();
            }
            // 1 s trace
            const m = cols[cols.length - 1], gl = m.left + 4, gr = m.right - 8, gt = top + 3, gb = top + ROW_H - 4;
            ctx.fillStyle = '#fafafa'; ctx.fillRect(gl, gt, gr - gl, gb - gt);
            ctx.strokeStyle = '#e1e1e1'; ctx.lineWidth = 1; ctx.strokeRect(gl + 0.5, gt + 0.5, gr - gl - 1, gb - gt - 1);
            const g = this.source.rowGraph(row);
            if (g) { ctx.strokeStyle = '#0067c0'; ctx.lineWidth = 1; ctx.lineJoin = 'round'; g.draw(ctx, gl + 2, gt + 2, gr - gl - 4, gb - gt - 4); }
        }
        if (rows === 0) { ctx.fillStyle = '#6e6e6e'; ctx.textAlign = 'left'; ctx.font = '13px "Segoe UI", system-ui, sans-serif'; ctx.fillText('No channels connected yet.', 12, HEAD_H + 24); }
        // header (last: rows scrolled under it are hidden)
        ctx.fillStyle = '#f5f5f5'; ctx.fillRect(0, 0, this.w, HEAD_H);
        ctx.fillStyle = '#e0e0e0'; ctx.fillRect(0, HEAD_H - 1, this.w, 1);
        ctx.fillStyle = '#5c5c5c'; ctx.font = '13px "Segoe UI", system-ui, sans-serif';
        for (const col of cols) { ctx.textAlign = col.right ? 'right' : 'left'; ctx.fillText(col.title, col.right ? col.right - PAD : col.left + PAD, HEAD_H / 2); }
        // scroll indicator
        const total = rows * ROW_H, view = this.h - HEAD_H;
        if (total > view) {
            const hgt = Math.max(20, view * view / total), y = HEAD_H + (view - hgt) * (this.scroll / (total - view));
            ctx.fillStyle = 'rgba(0,0,0,.25)'; ctx.fillRect(this.w - 5, y, 3, hgt);
        }
    }
}
