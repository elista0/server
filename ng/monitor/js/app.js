// app.js - NGDevices Monitor for the browser (MonitorDlg.cpp)
//
//   Devices    "Add device…" (browser chooser) or "Add simulated"; tick and "Add selected to session"
//   Channels   pick a session device, tick channels, "Connect selected channels"
//   Session    Start / Pause / Resume / Stop / Release
//   Table      every connected channel: samples, time read, buffer, dt, last value, 1 s trace;
//              "Graph" opens the big graph (bigGraph.js)
// Reading: every 40 ms the available samples of all channels are polled and data is read only
// in whole aligned blocks (1 / gcd of the rates), so every channel advances by the same time.
import { NG } from '../../common/ngdevices/ngdevices.js?v=8';
import { createSimDevice } from '../../common/sim/simulator.js?v=8';
import { ChannelView } from './channelView.js?v=8';
import { MiniGraph } from './miniGraph.js?v=8';
import { onBigGraphShow, onBigGraphData, onBigGraphHide } from './bigGraph.js?v=8';

const BUILD = '8';
const POLL_MS = 40, SCREEN_MS = 100, BATTERY_MS = 5000, STALL_WARN_MS = 2000, MAX_EVENT_LINES = 500;
const REALIGN_ON_SYNC = true;     // after a SYNC, discard what is buffered on every channel

const $ = (id) => document.getElementById(id);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const { Err, ErrName, State, StateName, DeviceType, Mode, ModeName } = NG;

////////////////////////////////////////////////////////////////////////////// names and units
const isWireless = (p) => p.deviceType === DeviceType.Wireless;
function channelName(wireless, mode, i) {
    if (!wireless) return ['BVP', 'SC', 'Temp', 'AccX', 'AccY', 'AccZ'][i] || '?';
    if (i >= 2 && i < 8) return ['AccX', 'AccY', 'AccZ', 'GyroX', 'GyroY', 'GyroZ'][i - 2];
    if (i === 1) return mode === Mode.ECG ? 'EKG' : mode === Mode.EEG ? 'EEG' : 'EMG';
    if (i === 0) return mode === Mode.ECG ? 'Resp' : 'Ch0';
    return '?';
}
function channelUnit(wireless, mode, i) {
    if (!wireless) return ['%', 'uS', 'C', 'g', 'g', 'g'][i] || '';
    if (i >= 2 && i <= 4) return 'g';
    if (i >= 5) return 'deg/s';
    if (i === 1) return mode === Mode.ECG ? 'mV' : 'uV';
    return mode === Mode.ECG ? 'a.u.' : '';
}
const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
const fmt = (v, d) => Number.isFinite(v) ? v.toFixed(d) : '';
const fmtG = (v) => Number.isFinite(v) ? Number(v.toPrecision(6)).toString() : '';

////////////////////////////////////////////////////////////////////////////// state
const app = {
    t0: performance.now(),
    entries: [],          // known devices: { params, checked }
    session: null,
    devices: [],          // session devices: { params, handle, name, wireless, mode, mask, state, battery }
    channels: [],         // connected channels (table rows)
    state: 'none',        // none | idle | started | paused | stopped
    busy: false,
    blockRate: 0, blocks: 0, partialReads: 0, stalledSince: 0, stallReported: false,
    buffer: new Float32Array(1 << 16),
};

////////////////////////////////////////////////////////////////////////////// events log
function log(source, text) {
    const t = ((performance.now() - app.t0) / 1000).toFixed(2).padStart(7, '\u00a0');
    const el = $('events');
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
    el.textContent += `[${t}\u00a0s] ${source} ${text}\n`;
    const lines = el.textContent.split('\n');
    if (lines.length > MAX_EVENT_LINES) el.textContent = lines.slice(-MAX_EVENT_LINES).join('\n');
    if (atBottom) el.scrollTop = el.scrollHeight;
}

////////////////////////////////////////////////////////////////////////////// buttons
function updateButtons() {
    const s = app.session, running = app.state === 'started' || app.state === 'paused';
    const set = (id, on) => { $(id).disabled = !on; };
    set('btnAdd', !app.busy && !running && NG.isSupported());
    set('btnSim', !app.busy && !running);
    set('btnAddToSession', !app.busy && !running && app.entries.some(e => e.checked && !findSessionDevice(e.params)));
    set('deviceSelect', !app.busy && app.devices.length > 0);
    set('btnConnect', !app.busy && !running && $('deviceSelect').selectedIndex >= 0 && app.devices.length > 0);
    set('btnStart', !app.busy && !!s && app.channels.length > 0 && (app.state === 'idle' || app.state === 'stopped'));
    set('btnPause', !app.busy && app.state === 'started');
    set('btnResume', !app.busy && app.state === 'paused');
    set('btnStop', !app.busy && running);
    set('btnRelease', !app.busy && !!s);
    const b = $('sessionState');
    b.className = 'badge' + (app.state === 'started' ? ' started' : app.state === 'paused' ? ' paused' : '');
}
function setState(state, label) { app.state = state; $('sessionState').textContent = label; updateButtons(); }
function setBusy(text) { app.busy = !!text; app.busyText = text || ''; updateButtons(); updateStatusBar(); }
function updateStatusBar() {
    const parts = [`${app.devices.length} device(s) in session`, `${app.channels.length} channel(s)`, `poll ${POLL_MS} ms`, 'Web Bluetooth' + (NG.isSupported() ? '' : ' NOT AVAILABLE in this browser'), 'build ' + BUILD];
    if (app.busy) parts.push('busy: ' + app.busyText);
    $('statusBar').textContent = parts.join('  ·  ');
    $('tabLiveCount').textContent = app.channels.length ? String(app.channels.length) : '';
}

// Mobile tab switcher (the tab bar shows only on narrow screens).
const mq = window.matchMedia('(max-width: 860px)');
function setTab(t) {
    $$('.app')[0].dataset.tab = t;
    $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
    if (t === 'live') { view.resize(); view.redraw(); }     // the canvas had no size while hidden
}
function updateSummary() {
    $('gridSummary').textContent = app.blockRate
        ? `Aligned blocks ${(1000 / app.blockRate).toPrecision(4)} ms  ·  poll ${POLL_MS} ms  ·  ${app.blocks} blocks = ${(app.blocks / app.blockRate).toFixed(3)} s per channel  ·  partial reads ${app.partialReads}`
        : '';
}

////////////////////////////////////////////////////////////////////////////// device list
const keyOf = (p) => p.DeviceId || p.Name;
function findSessionDevice(p) { return app.devices.find(d => keyOf(d.params) === keyOf(p)); }
function addEntry(params, how) {
    const old = app.entries.find(e => keyOf(e.params) === keyOf(params));
    if (old) { old.params.DB = params.DB || old.params.DB; renderDevices(); return; }
    app.entries.push({ params, checked: true, name: params.SerialNumber });
    log('devices', `${how} ${params.SerialNumber} (${ModeName[NG.modeOf(params)]})`);
    renderDevices();
}
function renderDevices() {
    const tb = $('deviceTable').tBodies[0];
    tb.innerHTML = '';
    app.entries.forEach((e, i) => {
        const p = e.params, sd = findSessionDevice(p), tr = tb.insertRow();
        const cb = document.createElement('input');
        cb.type = 'checkbox'; cb.checked = e.checked && !sd; cb.disabled = !!sd;
        cb.addEventListener('change', () => { e.checked = cb.checked; updateButtons(); });
        tr.insertCell().appendChild(cb);
        tr.addEventListener('click', (ev) => { if (ev.target !== cb && !cb.disabled) { cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); } });
        const name = tr.insertCell(); name.textContent = e.name + (p.bluetoothDevice && p.bluetoothDevice.simulated ? ' (sim)' : ''); name.className = 'name';
        tr.insertCell().textContent = ModeName[sd ? sd.mode : NG.modeOf(p)];
        const rssi = tr.insertCell(); rssi.className = 'r'; rssi.textContent = p.DB ? p.DB : '-';
        const bat = tr.insertCell(); bat.className = 'r'; bat.textContent = sd && sd.battery ? `${sd.battery.toFixed(0)} %` : '-';
        tr.insertCell().textContent = sd ? (StateName[sd.state] || 'in session') : '';
    });
    $('scanStatus').textContent = app.entries.length ? `${app.entries.length} device(s)` : '';
    updateButtons();
}

async function addFromChooser() {
    try {
        const p = await NG.requestDevice();
        if (p) addEntry(p, 'added');
    } catch (e) { log('devices', 'chooser: ' + e.message); }
}
async function addSimulated() {
    const kind = $('simKind').value;
    const n = app.entries.filter(e => e.params.bluetoothDevice.simulated).length;
    const dev = createSimDevice({ kind, ppm: [40, -500, -30, 15, 70][n % 5], loss: 0.001 });
    const p = NG.paramsFromDevice(dev);
    await NG.refreshAdvertisement(p, 400);
    addEntry(p, 'simulated');
}

////////////////////////////////////////////////////////////////////////////// session
function ensureSession() {
    if (app.session) return;
    app.session = NG.createSession(onDeviceState);
    app.blocks = app.partialReads = 0;
    setState('idle', 'READY');
    log('session', 'created');
}
function addSelectedToSession() {
    const pick = app.entries.filter(e => e.checked && !findSessionDevice(e.params));
    if (!pick.length) { log('session', 'tick the devices to add first'); return; }
    ensureSession();
    for (const e of pick) {
        const handle = app.devices.length;
        const err = app.session.addDevice(e.params, handle);
        if (err !== Err.SUCCESS) { log(e.name, 'add failed: ' + ErrName[err]); continue; }
        const st = app.session.getChannelStatus(handle);
        app.devices.push({ params: e.params, handle, name: e.name, wireless: isWireless(e.params), mode: NG.modeOf(e.params), mask: st.mask, state: 0, battery: 0 });
        e.checked = false;
        log(e.name, `added (${ModeName[NG.modeOf(e.params)]}, channels 0x${st.mask.toString(16).toUpperCase()})`);
    }
    fillDeviceSelect(app.devices.length - 1);
    renderDevices();
    updateStatusBar();
    if (mq.matches && app.devices.length) setTab('channels');
}
function fillDeviceSelect(select) {
    const sel = $('deviceSelect');
    sel.innerHTML = '';
    for (const d of app.devices) sel.add(new Option(`${d.name}  (${ModeName[d.mode]})`));
    if (app.devices.length) sel.selectedIndex = Math.max(0, Math.min(select, app.devices.length - 1));
    fillChannelList();
}
function fillChannelList() {
    const tb = $('channelTable').tBodies[0];
    tb.innerHTML = '';
    const d = app.devices[$('deviceSelect').selectedIndex];
    if (!d) { $('connectInfo').textContent = ''; updateButtons(); return; }
    let count = d.wireless ? 8 : 6;
    for (let ch = count; ch < 32; ++ch) if (d.mask & (1 << ch)) count = ch + 1;
    for (let ch = 0; ch < count; ++ch) {
        const available = (d.mask & (1 << ch)) !== 0;
        const connected = app.channels.find(c => c.device === d && c.index === ch);
        const tr = tb.insertRow(), cbCell = tr.insertCell();
        let cb = null;
        if (!connected && available) {
            cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true; cb.dataset.ch = ch;
            cbCell.appendChild(cb);
        }
        tr.addEventListener('click', (ev) => { if (cb && ev.target !== cb) cb.checked = !cb.checked; });
        tr.insertCell().textContent = ch;
        tr.insertCell().textContent = channelName(d.wireless, d.mode, ch);
        const st = tr.insertCell();
        st.textContent = connected ? `connected, ${connected.rate} Hz` : available ? '' : 'not available';
        if (!available) tr.querySelectorAll('td').forEach(td => td.classList.add('dim'));
    }
    $('connectInfo').textContent = `${d.name}  mask 0x${d.mask.toString(16).toUpperCase().padStart(2, '0')}`;
    updateButtons();
}
async function connectSelected() {
    const d = app.devices[$('deviceSelect').selectedIndex];
    if (!d || app.busy) return;
    const chans = [...$('channelTable').querySelectorAll('input[data-ch]')].filter(c => c.checked).map(c => Number(c.dataset.ch));
    if (!chans.length) { log(d.name, 'tick the channels to connect first'); return; }
    const firstConnect = !app.channels.some(c => c.device === d);
    setBusy('connecting ' + d.name);
    if (firstConnect) log(d.name, 'connecting (can take several seconds)...');
    // The first channel opens the device (several seconds). Only a DEVICE_NOT_READY before the
    // device is open means it failed to connect; once open, an out-of-range channel is just
    // skipped. Opening also reveals the real mode, so the channel list is refreshed then (a
    // wireless sensor added with an unknown mode showed all 8 channels and mask 0xFF).
    let opened = !firstConnect;
    for (const ch of chans) {
        const r = await app.session.connectChannel(d.handle, ch);
        if (!opened && r.error === Err.DEVICE_NOT_READY) {
            log(d.name, 'could not connect: ' + (app.session.deviceError(d.handle) || ErrName[r.error]));
            break;
        }
        if (!opened) { opened = true; refreshDeviceMode(d); }
        const name = channelName(d.wireless, d.mode, ch);
        if (r.error) {
            const why = r.error === Err.OUT_OF_RANGE ? `not available in ${ModeName[d.mode]} mode` : ErrName[r.error];
            log(d.name, `channel ${ch} ${name}: ${why}`);
            continue;
        }
        addChannel(d, ch, r.channel, r.sampleRate);
        log(d.name, `channel ${ch} ${name} connected, ${r.sampleRate} Hz`);
    }
    recomputeBlocks();
    setBusy(null);
    fillChannelList();
    readBattery();
    if (mq.matches && app.channels.length) setTab('live');
}
// The sensor reports its mode once connected: names and mask may change.
function refreshDeviceMode(d) {
    const mask = app.session.getChannelStatus(d.handle).mask;
    const proc = app.session.wirelessProcessors.get(d.handle);
    if (proc) d.mode = proc.mode === 0 ? Mode.EMG : proc.mode === 1 ? Mode.ECG : proc.mode === 3 ? Mode.EEG : d.mode;
    if (mask !== d.mask) { d.mask = mask; log(d.name, `mode ${ModeName[d.mode]}, channels 0x${mask.toString(16).toUpperCase()}`); }
    const sel = $('deviceSelect').selectedIndex;
    fillDeviceSelect(sel);
}
function addChannel(d, index, handle, rate) {
    app.channels.push({
        device: d, index, handle, rate, sensor: d.name, channel: channelName(d.wireless, d.mode, index),
        unit: channelUnit(d.wireless, d.mode, index), perBlock: 0, available: 0, samples: 0, last: NaN, dt: 0,
        mini: new MiniGraph(rate), big: null,
    });
    view.rowsChanged();
    updateStatusBar();
}
function recomputeBlocks() {
    app.blockRate = 0;
    for (const c of app.channels) app.blockRate = gcd(app.blockRate, c.rate);
    if (!app.blockRate) return;
    for (const c of app.channels) c.perBlock = c.rate / app.blockRate;
    log('reader', `aligned blocks of ${(1000 / app.blockRate).toPrecision(4)} ms = ${app.channels.map(c => c.perBlock).join(' ')} samples`);
    updateSummary();
}

function start() {
    const e = app.session.start();
    if (e) { log('session', 'start refused: ' + ErrName[e]); return; }
    app.stalledSince = 0; app.stallReported = false;
    setState('started', 'STARTED'); log('session', 'STARTED');
    if (mq.matches) setTab('live');       // on a phone, jump to the live view
}
function pause() { app.session.pause(); setState('paused', 'PAUSED'); log('session', 'PAUSED'); }
function resume() { app.session.resume(); app.stalledSince = 0; app.stallReported = false; setState('started', 'RESUMED'); log('session', 'RESUMED'); }
function stop() { app.session.stop(); setState('stopped', 'STOPPED'); log('session', 'STOPPED'); }
async function release() {
    if (!app.session) return;
    setBusy('releasing');
    for (const c of app.channels) closeBigGraph(c);
    await app.session.release();
    log('session', 'RELEASED');
    app.session = null;
    app.devices = [];
    app.channels = [];
    app.blockRate = 0; app.blocks = app.partialReads = 0;
    view.rowsChanged();
    fillDeviceSelect(0);
    setBusy(null);
    setState('none', 'NO SESSION');
    renderDevices();
    updateSummary();
}

function onDeviceState(handle, state) {
    const d = app.devices.find(x => x.handle === handle);
    const name = d ? d.name : `device ${handle}`;
    if (d) d.state = state;
    log(name, StateName[state] || `state ${state}`);
    renderDevices();
    if (state === State.SYNC && REALIGN_ON_SYNC && app.session && app.channels.length) realign();
}
// Discards everything buffered on every channel, so all channels continue from the same moment.
function realign() {
    const dropped = [];
    for (const c of app.channels) {
        const n = app.session.getAvailableData(c.handle);
        if (!n) continue;
        const got = app.session.getData(c.handle, app.buffer, n);
        dropped.push(`${c.sensor}.${c.channel} ${Math.round(1000 * got / c.rate)} ms`);
    }
    log('reader', 'realigned, dropped: ' + (dropped.join(' ') || 'nothing'));
}

////////////////////////////////////////////////////////////////////////////// reading
function pollAndRead() {
    const s = app.session;
    if (!s || app.busy || !app.channels.length || !app.blockRate) return;
    let blocks = Infinity, someData = false;
    for (const c of app.channels) {
        c.available = s.getAvailableData(c.handle);
        if (c.available) someData = true;
        blocks = Math.min(blocks, Math.floor(c.available / c.perBlock));
    }
    if (!blocks || blocks === Infinity) {
        if (someData) {
            if (!app.stalledSince) app.stalledSince = performance.now();
            if (!app.stallReported && performance.now() - app.stalledSince > STALL_WARN_MS) {
                log('reader', 'waiting for data from: ' + app.channels.filter(c => c.available < c.perBlock).map(c => `${c.sensor}.${c.channel}`).join(' '));
                app.stallReported = true;
            }
        }
        return;
    }
    if (app.stallReported) log('reader', 'all channels have data again');
    app.stalledSince = 0; app.stallReported = false;
    for (const c of app.channels) {
        const want = blocks * c.perBlock;
        if (app.buffer.length < want) app.buffer = new Float32Array(want * 2);
        const got = s.getData(c.handle, app.buffer, want);
        if (got !== want) { ++app.partialReads; log(c.sensor, `${c.channel}: read ${got} of ${want} samples (channels no longer aligned)`); }
        if (got) {
            c.last = app.buffer[got - 1];
            c.mini.push(app.buffer, got);
            if (c.big) onBigGraphData(c.big, graphInfo(c), app.buffer, got);
        }
        c.samples += got;
    }
    app.blocks += blocks;
    view.redraw();
}
function refreshScreen() {
    if (app.session && !app.busy) for (const c of app.channels) c.dt = app.session.getChannelDt(c.handle);
    updateSummary();
    view.redraw();
}
function readBattery() {
    if (!app.session || app.busy) return;
    for (const d of app.devices) {
        const b = app.session.getDeviceBattery(d.handle);
        if (b.error === Err.SUCCESS && b.percent) d.battery = b.percent;
    }
    renderDevices();
}

////////////////////////////////////////////////////////////////////////////// table + big graph
function graphInfo(c) { return { parent: $('graphLayer'), sensor: c.sensor, channel: c.channel, index: c.index, sampleRate: c.rate, unit: c.unit }; }
function closeBigGraph(c) { if (c.big) { onBigGraphHide(c.big, graphInfo(c)); c.big = null; } }
const view = new ChannelView($('grid'), {
    rowCount: () => app.channels.length,
    rowChecked: (r) => !!app.channels[r].big,
    rowGraph: (r) => app.channels[r].mini,
    rowText: (r, key) => {
        const c = app.channels[r];
        switch (key) {
            case 'sensor': return c.sensor;
            case 'channel': return c.channel;
            case 'index': return String(c.index);
            case 'hz': return String(c.rate);
            case 'samples': return String(c.samples);
            case 'read': return fmt(c.samples / c.rate, 3);
            case 'buffer': return fmt(1000 * c.available / c.rate, 1);
            case 'dt': return fmt(c.dt, 6);
            case 'last': return fmtG(c.last);
            default: return '';
        }
    },
    rowCheckClicked: (r) => {
        const c = app.channels[r];
        if (c.big) { closeBigGraph(c); log(c.sensor, c.channel + ': big graph closed'); return; }
        const h = onBigGraphShow(graphInfo(c));
        if (!h) { log(c.sensor, c.channel + ': big graph could not be created'); return; }
        c.big = h;
        h.onClose = () => { closeBigGraph(c); view.redraw(); log(c.sensor, c.channel + ': big graph closed'); };
        log(c.sensor, c.channel + ': big graph opened');
    },
});

////////////////////////////////////////////////////////////////////////////// start-up
function init() {
    $('btnAdd').addEventListener('click', addFromChooser);
    $('btnSim').addEventListener('click', addSimulated);
    $('btnAddToSession').addEventListener('click', addSelectedToSession);
    $('deviceSelect').addEventListener('change', fillChannelList);
    $('btnConnect').addEventListener('click', connectSelected);
    $('btnStart').addEventListener('click', start);
    $('btnPause').addEventListener('click', pause);
    $('btnResume').addEventListener('click', resume);
    $('btnStop').addEventListener('click', stop);
    $('btnRelease').addEventListener('click', release);
    $$('.tabs button').forEach(b => b.addEventListener('click', () => setTab(b.dataset.tab)));
    setInterval(pollAndRead, POLL_MS);
    setInterval(refreshScreen, SCREEN_MS);
    setInterval(readBattery, BATTERY_MS);
    const frame = () => { view.render(); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
    window.addEventListener('beforeunload', () => { if (app.session) app.session.release(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden && app.state === 'started') log('app', 'page hidden: the browser slows its timers, keep this tab visible while recording'); });
    setState('none', 'NO SESSION');
    updateStatusBar();
    if (!NG.isSupported()) log('app', 'Web Bluetooth is not available: use Chrome or Edge, over https or http://localhost. Simulated sensors still work.');
    else log('app', 'ready - "Add device…" opens the Bluetooth chooser');
    NG.getPermittedDevices().then(list => list.forEach(p => addEntry(p, 'permitted earlier:')));
    renderDevices();
}
init();
window.ngMonitor = app;     // for debugging in the console
