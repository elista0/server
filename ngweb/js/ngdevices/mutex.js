// mutex.js - serialises async operations (one GATT operation / one command at a time)
export class Mutex {
    constructor() { this.tail = Promise.resolve(); this.locked = false; }
    // Runs fn when the previous holders are done; returns fn's result.
    run(fn) {
        const result = this.tail.then(async () => {
            this.locked = true;
            try { return await fn(); }
            finally { this.locked = false; }
        });
        this.tail = result.catch(() => { });
        return result;
    }
}
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
