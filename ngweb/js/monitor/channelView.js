// channelView.js - the "Connected channels" table on one canvas (ChannelView.cpp).
// Wide screens: a full table (header, checkbox, text columns, 1 s trace per row).
// Narrow screens (phones/tablets): a compact card per row - two text lines, a big "Graph"
// toggle and a full-width trace - with finger drag-scrolling and tap to toggle.
export const COLS = [
    { key: 'graph', title: 'Graph', w: 52 }, { key: 'sensor', title: 'Sensor', w: 100 },
    { key: 'channel', title: 'Channel', w: 66 }, { key: 'index', title: '#', w: 30, right: true },
    { key: 'hz', title: 'Hz', w: 54, right: true }, { key: 'samples', title: 'Samples', w: 86, right: true },
    { key: 'read', title: 'Read s', w: 70, right: true }, { key: 'buffer', title: 'Buffer ms', w: 76, right: true },
    { key: 'dt', title: 'dt', w: 84, right: true }, { key: 'last', title: 'Last value', w: 100, right: true },
    { key: 'mini', title: 'Last 1 s', w: 160 },
];
const ROW_H = 32, HEAD_H = 26, PAD = 6;
const C_ROW = 86, C_PILL_W = 74, C_PILL_H = 34, C_PAD = 12;
const COMPACT_MAX_W = 620;
const FONT = '"Segoe UI", system-ui, sans-serif';

export class ChannelView {
    // source: { rowCount(), rowText(row, key), rowChecked(row), rowGraph(row), rowCheckClicked(row) }
    constructor(canvas, source) {
        this.canvas = canvas;
        this.source = source;
        this.ctx = canvas.getContext('2d');
        this.scroll = 0;
        this.dirty = true;
        this.compact = false;
        new ResizeObserver(() => { this.resize(); this.redraw(); }).observe(canvas.parentElement);
        canvas.addEventListener('wheel', (e) => { this.setScroll(this.scroll + e.deltaY); e.preventDefault(); }, { passive: false });
        this.addPointer();
        this.resize();
    }
    get rowH() { return this.compact ? C_ROW : ROW_H; }
    get headH() { return this.compact ? 0 : HEAD_H; }

    resize() {
        const r = this.canvas.parentElement.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
        this.w = r.width; this.h = r.height;
        this.compact = r.width < COMPACT_MAX_W;
        this.canvas.width = Math.round(r.width * dpr); this.canvas.height = Math.round(r.height * dpr);
        this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.setScroll(this.scroll);
    }
    redraw() { this.dirty = true; }
    rowsChanged() { this.setScroll(this.scroll); this.redraw(); }
    setScroll(v) {
        const max = Math.max(0, this.source.rowCount() * this.rowH - (this.h - this.headH));
        this.scroll = Math.max(0, Math.min(max, v));
        this.dirty = true;
    }

    ////////////////////////////////////////////////////////////////////// interaction
    // One handler for mouse and touch: a short press is a tap (toggle), a drag scrolls.
    addPointer() {
        let active = false, startY = 0, startX = 0, startScroll = 0, moved = false;
        const c = this.canvas;
        c.addEventListener('pointerdown', (e) => {
            active = true; moved = false;
            startY = e.clientY; startX = e.clientX; startScroll = this.scroll;
            try { c.setPointerCapture(e.pointerId); } catch { }
        });
        c.addEventListener('pointermove', (e) => {
            if (!active) return;
            if (Math.abs(e.clientY - startY) > 4 || Math.abs(e.clientX - startX) > 4) moved = true;
            if (moved) this.setScroll(startScroll - (e.clientY - startY));
        });
        const end = (e) => {
            if (!active) return;
            active = false;
            try { c.releasePointerCapture(e.pointerId); } catch { }
            if (!moved) this.onTap(e);
        };
        c.addEventListener('pointerup', end);
        c.addEventListener('pointercancel', () => { active = false; });
    }
    onTap(e) {
        const r = this.canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
        if (y < this.headH) return;
        const row = Math.floor((y - this.headH + this.scroll) / this.rowH);
        if (row < 0 || row >= this.source.rowCount()) return;
        const top = this.headH + row * this.rowH - this.scroll;
        const hit = this.compact
            ? (x >= this.w - C_PAD - C_PILL_W && x <= this.w - C_PAD && y >= top + 6 && y <= top + 6 + C_PILL_H)
            : (x < COLS[0].w);
        if (hit) { this.source.rowCheckClicked(row); this.redraw(); }
    }

    ////////////////////////////////////////////////////////////////////// drawing
    render() {
        if (!this.dirty) return;
        this.dirty = false;
        const ctx = this.ctx, rows = this.source.rowCount();
        ctx.clearRect(0, 0, this.w, this.h);
        ctx.textBaseline = 'middle';
        if (rows === 0) {
            ctx.fillStyle = '#6e6e6e'; ctx.textAlign = 'left'; ctx.font = `14px ${FONT}`;
            ctx.fillText('No channels connected yet.', 14, this.headH + 24);
            return;
        }
        if (this.compact) this.renderCompact(ctx, rows); else this.renderTable(ctx, rows);
        this.scrollbar(ctx, rows);
    }
    scrollbar(ctx, rows) {
        const total = rows * this.rowH, view = this.h - this.headH;
        if (total <= view) return;
        const hgt = Math.max(24, view * view / total), y = this.headH + (view - hgt) * (this.scroll / (total - view));
        ctx.fillStyle = 'rgba(0,0,0,.22)'; ctx.fillRect(this.w - 4, y, 3, hgt);
    }

    renderTable(ctx, rows) {
        const cols = this.columns();
        ctx.font = `13px ${FONT}`;
        const first = Math.floor(this.scroll / ROW_H);
        for (let row = first; row < rows; ++row) {
            const top = HEAD_H + row * ROW_H - this.scroll;
            if (top >= this.h) break;
            const mid = top + ROW_H / 2;
            if (row & 1) { ctx.fillStyle = '#fafafa'; ctx.fillRect(0, top, this.w, ROW_H); }
            ctx.fillStyle = '#ededed'; ctx.fillRect(0, top + ROW_H - 1, this.w, 1);
            this.checkbox(ctx, cols[0].left + 12, top + (ROW_H - 14) / 2, 14, this.source.rowChecked(row));
            for (let c = 1; c < cols.length - 1; ++c) {
                const col = cols[c];
                ctx.font = (col.key === 'sensor' ? '600 ' : '') + `13px ${FONT}`;
                ctx.fillStyle = col.key === 'index' ? '#5c5c5c' : '#1b1b1b';
                ctx.textAlign = col.right ? 'right' : 'left';
                ctx.save(); ctx.beginPath(); ctx.rect(col.left, top, col.right - col.left, ROW_H); ctx.clip();
                ctx.fillText(this.source.rowText(row, col.key), col.right ? col.right - PAD : col.left + PAD, mid);
                ctx.restore();
            }
            const m = cols[cols.length - 1];
            this.trace(ctx, m.left + 4, top + 3, m.right - m.left - 12, ROW_H - 7, this.source.rowGraph(row));
        }
        // header last, so scrolled rows are hidden under it
        ctx.fillStyle = '#f5f5f5'; ctx.fillRect(0, 0, this.w, HEAD_H);
        ctx.fillStyle = '#e0e0e0'; ctx.fillRect(0, HEAD_H - 1, this.w, 1);
        ctx.fillStyle = '#5c5c5c'; ctx.font = `13px ${FONT}`;
        for (const col of cols) { ctx.textAlign = col.right ? 'right' : 'left'; ctx.fillText(col.title, col.right ? col.right - PAD : col.left + PAD, HEAD_H / 2); }
    }

    renderCompact(ctx, rows) {
        const first = Math.floor(this.scroll / C_ROW);
        const s = this.source;
        for (let row = first; row < rows; ++row) {
            const top = row * C_ROW - this.scroll;
            if (top >= this.h) break;
            ctx.fillStyle = '#ededed'; ctx.fillRect(0, top + C_ROW - 1, this.w, 1);
            const textRight = this.w - C_PAD - C_PILL_W - 10;
            // line 1: sensor + channel
            ctx.textAlign = 'left';
            ctx.save(); ctx.beginPath(); ctx.rect(C_PAD, top, textRight - C_PAD, 44); ctx.clip();
            ctx.font = `600 15px ${FONT}`; ctx.fillStyle = '#1b1b1b';
            const sensor = s.rowText(row, 'sensor');
            ctx.fillText(sensor, C_PAD, top + 16);
            const sw = ctx.measureText(sensor).width;
            ctx.font = `14px ${FONT}`; ctx.fillStyle = '#0067c0';
            ctx.fillText(s.rowText(row, 'channel'), C_PAD + sw + 8, top + 16);
            // line 2: details
            ctx.font = `12px ${FONT}`; ctx.fillStyle = '#5c5c5c';
            const line2 = `#${s.rowText(row, 'index')} · ${s.rowText(row, 'hz')} Hz · ${s.rowText(row, 'read')}s · buf ${s.rowText(row, 'buffer')}ms · last ${s.rowText(row, 'last')}`;
            ctx.fillText(line2, C_PAD, top + 35);
            ctx.restore();
            // graph toggle pill
            this.pill(ctx, this.w - C_PAD - C_PILL_W, top + 6, C_PILL_W, C_PILL_H, s.rowChecked(row));
            // full-width trace
            this.trace(ctx, C_PAD, top + 48, this.w - 2 * C_PAD, C_ROW - 54, s.rowGraph(row));
        }
    }

    checkbox(ctx, x, y, size, checked) {
        if (checked) {
            ctx.fillStyle = '#0067c0'; ctx.fillRect(x, y, size, size);
            ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
            ctx.beginPath(); ctx.moveTo(x + size * .22, y + size * .54); ctx.lineTo(x + size * .42, y + size * .74); ctx.lineTo(x + size * .78, y + size * .28); ctx.stroke();
        } else {
            ctx.fillStyle = '#fff'; ctx.fillRect(x, y, size, size);
            ctx.strokeStyle = '#8a8a8a'; ctx.lineWidth = 1; ctx.strokeRect(x + .5, y + .5, size - 1, size - 1);
        }
    }
    pill(ctx, x, y, w, h, checked) {
        const r = h / 2;
        ctx.beginPath();
        ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
        if (checked) { ctx.fillStyle = '#0067c0'; ctx.fill(); ctx.fillStyle = '#fff'; }
        else { ctx.fillStyle = '#fff'; ctx.fill(); ctx.strokeStyle = '#b8b8b8'; ctx.lineWidth = 1; ctx.stroke(); ctx.fillStyle = '#0067c0'; }
        ctx.font = `600 13px ${FONT}`; ctx.textAlign = 'center';
        ctx.fillText('Graph', x + w / 2, y + h / 2 + 1);
    }
    trace(ctx, x, y, w, h, g) {
        ctx.fillStyle = '#fafafa'; ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = '#e1e1e1'; ctx.lineWidth = 1; ctx.strokeRect(x + .5, y + .5, w - 1, h - 1);
        if (g) { ctx.strokeStyle = '#0067c0'; ctx.lineWidth = 1; ctx.lineJoin = 'round'; g.draw(ctx, x + 2, y + 2, w - 4, h - 4); }
    }

    columns() {
        let x = 0;
        const out = COLS.map(c => { const o = { ...c, left: x, right: x + c.w }; x += c.w; return o; });
        out[out.length - 1].right = Math.max(out[out.length - 1].right, this.w);
        return out;
    }
}
