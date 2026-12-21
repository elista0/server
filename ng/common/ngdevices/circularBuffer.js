// circularBuffer.js - per-channel sample buffer (CircularBuffer.h): overwrites the oldest
// samples when full, AddBulk interpolates from the last value to a target value.
export class CircularBuffer {
    constructor(capacity) {
        this.size = Math.max(1, capacity | 0);
        this.data = new Float32Array(this.size);
        this.reset();
    }
    reset() {
        this.iAdd = 0;
        this.iGet = 0;
        this.busy = 0;
        this.last = 0;
    }
    get available() { return this.busy; }

    add(value) {
        this.last = value;
        this.data[this.iAdd] = value;
        this.iAdd = (this.iAdd + 1) % this.size;
        if (this.busy === this.size) this.iGet = (this.iGet + 1) % this.size;   // full: drop oldest
        else ++this.busy;
    }
    // 'size' values from the last value towards endValue (NaN endValue: repeat the last value)
    addBulk(endValue, size) {
        let value = this.last;
        if (Number.isNaN(endValue)) endValue = value;
        const inc = (endValue - value) / (size + 1);
        for (let i = 0; i < size; ++i) {
            value += inc;
            this.add(value);
        }
    }
    // Copies up to 'count' samples into out (Float32Array), returns the number copied.
    get(out, count) {
        const n = Math.min(count, this.busy, out.length);
        for (let k = 0; k < n; ++k) {
            out[k] = this.data[this.iGet];
            this.iGet = (this.iGet + 1) % this.size;
        }
        this.busy -= n;
        return n;
    }
}
