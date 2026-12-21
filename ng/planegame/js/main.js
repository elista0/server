// main.js - EMG Flight: connect an EMG sensor, calibrate relax/contract, then fly the plane
// through the rings with muscle contraction. Works with a real sensor (Web Bluetooth), a
// controllable simulated sensor (mouse/keyboard drives the muscle through the real RMS pipeline),
// or practice mode (no sensor).
import { NG } from '../../common/ngdevices/ngdevices.js';
import { createSimDevice } from '../../common/sim/simulator.js';
import { EmgControl } from './emg.js';
import { GameEngine } from './engine.js';
import { Renderer } from './render.js';

const $ = (id) => document.getElementById(id);
const BUILD = '1';

const emg = new EmgControl();
const engine = new GameEngine();
let renderer = null;
let state = 'connect';          // connect | calibrate | play
let source = null;              // 'real' | 'sim' | 'practice'
let session = null;
let simDrive = 0;               // 0..1 effort fed to the simulated muscle
let input = { v: 0, pointer: false, kb: 0, hold: false };
let last = performance.now();
let gameStarted = false;

// ---------------------------------------------------------------- screens
function show(scr) {
    for (const s of ['connect', 'calibrate', 'play']) $('screen-' + s).classList.toggle('hidden', s !== scr);
    state = scr;
    if (scr === 'play') { ensureRenderer(); renderer.resize(); }
}
function status(msg) { $('connectStatus').textContent = msg; }

function ensureRenderer() { if (!renderer) renderer = new Renderer($('game')); }

// ---------------------------------------------------------------- connect
async function connectParams(params, label) {
    status('Connecting to ' + label + '… (can take a few seconds)');
    session = NG.createSession((h, st) => status(label + ': ' + NG.StateName[st]));
    session.addDevice(params, 0);
    const r = await session.connectChannel(0, 1);          // EMG = channel 1 (2048 Hz)
    if (r.error) { status('Could not connect: ' + NG.ErrName[r.error] + '. ' + (session.deviceError(0) || '')); session = null; return false; }
    session.start();
    emg.attach(session, r.channel, r.sampleRate);
    status('Connected (' + r.sampleRate + ' Hz). ');
    return true;
}

async function onChooser() {
    if (!NG.isSupported()) { status('Web Bluetooth is not available in this browser. Use Chrome/Edge, or try the simulated sensor / practice.'); return; }
    try {
        const p = await NG.requestDevice();
        if (!p) { status('No device selected.'); return; }
        source = 'real';
        if (await connectParams(p, p.SerialNumber)) toCalibrate();
    } catch (e) { status('Chooser error: ' + e.message); }
}
async function onSim() {
    source = 'sim';
    const dev = createSimDevice({ kind: 'EMG', name: 'WM-SIM', drive: () => simDrive });
    const p = NG.paramsFromDevice(dev);
    if (await connectParams(p, 'simulated EMG')) { bindInput(); toCalibrate(); }
}
function onPractice() {
    source = 'practice';
    emg.usePractice();
    bindInput();
    beginPlay();          // practice skips calibration
}

// ---------------------------------------------------------------- input (sim & practice)
function bindInput() {
    const c = $('game');
    const setFromClientY = (clientY) => {
        const r = c.getBoundingClientRect();
        input.v = Math.max(0, Math.min(1, 1 - (clientY - r.top) / r.height));
        input.pointer = true;
    };
    c.addEventListener('pointerdown', (e) => { setFromClientY(e.clientY); c.setPointerCapture?.(e.pointerId); });
    c.addEventListener('pointermove', (e) => { if (e.pressure > 0 || e.buttons || input.pointer) setFromClientY(e.clientY); });
    window.addEventListener('pointerup', () => { input.pointer = false; });
    // calibration bar area pointer too
    const cal = $('calStage');
    cal.addEventListener('pointerdown', (e) => { input.v = Math.max(0, Math.min(1, 1 - (e.clientY - cal.getBoundingClientRect().top) / cal.getBoundingClientRect().height)); });
    cal.addEventListener('pointermove', (e) => { if (e.buttons) input.v = Math.max(0, Math.min(1, 1 - (e.clientY - cal.getBoundingClientRect().top) / cal.getBoundingClientRect().height)); });
    window.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowUp' || e.key === 'w') { input.kb = Math.min(1, input.kb + 0.14); e.preventDefault(); }
        else if (e.key === 'ArrowDown' || e.key === 's') { input.kb = Math.max(0, input.kb - 0.14); e.preventDefault(); }
        else if (e.code === 'Space') { input.hold = true; e.preventDefault(); }
        else if (e.key === 'p' || e.key === 'P') togglePause();
    });
    window.addEventListener('keyup', (e) => { if (e.code === 'Space') input.hold = false; });
}
function applyInput() {
    if (source === 'real') return;
    let v = input.pointer ? input.v : input.kb;
    if (input.hold) v = 1;
    if (source === 'sim') simDrive = v;              // drive the simulated muscle (real RMS pipeline)
    else emg.setManual(v);                            // practice: direct control
}

// ---------------------------------------------------------------- calibration
let cal = { phase: 'idle', timer: 0, relax: 0, contract: 0, runMax: 1 };
function toCalibrate() { show('calibrate'); cal.phase = 'idle'; $('calPhase').textContent = 'Ready'; $('calInstruct').textContent = 'We will measure your muscle at rest, then during contraction, to set the control range.'; $('btnToGame').classList.add('hidden'); }
function startCalibration() {
    cal.phase = 'relax'; cal.timer = 3.0; emg.beginRecording();
    $('calInstruct').textContent = 'Relax your muscle completely.';
}
function updateCalib(dt) {
    cal.runMax = Math.max(cal.runMax * 0.995, emg.rawRms());
    const frac = Math.max(0, Math.min(1, emg.rawRms() / (cal.runMax * 1.1 + 1e-6)));
    $('calFill').style.height = (frac * 100) + '%';
    if (cal.phase === 'idle' || cal.phase === 'done') return;
    cal.timer -= dt;
    $('calPhase').textContent = (cal.phase === 'relax' ? 'RELAX' : 'CONTRACT') + '  ' + Math.max(0, cal.timer).toFixed(1) + 's';
    if (cal.timer <= 0) {
        const stat = emg.endRecording();
        if (cal.phase === 'relax') {
            cal.relax = stat.p50; cal.phase = 'contract'; cal.timer = 3.0; emg.beginRecording();
            $('calInstruct').textContent = 'Now contract the muscle firmly and hold.';
        } else {
            cal.contract = stat.p80; cal.phase = 'done';
            emg.calibrate(cal.relax, cal.contract);
            $('calPhase').textContent = 'Done';
            $('calInstruct').textContent = `Range set — rest ${cal.relax.toFixed(0)}, contract ${cal.contract.toFixed(0)} (µV RMS). Fly up by contracting.`;
            $('btnToGame').classList.remove('hidden');
        }
    }
}

// ---------------------------------------------------------------- play
function beginPlay() {
    show('play');
    engine.resize(renderer.w, renderer.h);
    engine.reset();
    applySliders();
    engine.start();
    gameStarted = true;
    overlayCountdown();
}
function overlayCountdown() {
    let n = 3;
    engine.pause();
    const ov = $('overlay'); ov.classList.remove('hidden'); ov.textContent = n;
    const iv = setInterval(() => {
        n--;
        if (n > 0) ov.textContent = n;
        else if (n === 0) ov.textContent = 'GO!';
        else { clearInterval(iv); ov.classList.add('hidden'); engine.start(); }
    }, 650);
}
function togglePause() {
    if (state !== 'play') return;
    if (engine.running) { engine.pause(); $('overlay').classList.remove('hidden'); $('overlay').textContent = 'Paused'; $('btnPause').textContent = 'Resume'; }
    else { engine.start(); $('overlay').classList.add('hidden'); $('btnPause').textContent = 'Pause'; }
}
function applySliders() {
    engine.setSpeed(+$('spd').value);
    engine.setSpacing(+$('spc').value);
    engine.setRingRadius(+$('ringsz').value / 100);
    $('spdVal').textContent = $('spd').value;
    $('spcVal').textContent = $('spc').value;
    $('ringszVal').textContent = (+$('ringsz').value) + '%';
}

// ---------------------------------------------------------------- loop
function frame(now) {
    const dt = Math.min(0.05, Math.max(0, (now - last) / 1000)); last = now;
    applyInput();
    emg.pump(dt);
    if (state === 'calibrate') updateCalib(dt);
    if (state === 'play' && renderer) {
        engine.update(dt, emg.level());
        renderer.draw(engine, emg, dt);
    }
    requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- wiring
function init() {
    $('btnChooser').addEventListener('click', onChooser);
    $('btnSim').addEventListener('click', onSim);
    $('btnPractice').addEventListener('click', onPractice);
    $('btnCalStart').addEventListener('click', startCalibration);
    $('btnCalSkip').addEventListener('click', () => { emg.calibrate(emg.rawRms() || 20, (emg.rawRms() || 20) * 4 + 100); beginPlay(); });
    $('btnToGame').addEventListener('click', beginPlay);
    $('btnPause').addEventListener('click', togglePause);
    $('btnRestart').addEventListener('click', () => { engine.reset(); applySliders(); overlayCountdown(); });
    $('btnRecal').addEventListener('click', () => { if (source === 'practice') return; show('calibrate'); cal.phase = 'idle'; $('btnToGame').classList.remove('hidden'); $('calPhase').textContent = 'Ready'; });
    for (const id of ['spd', 'spc', 'ringsz']) $(id).addEventListener('input', applySliders);
    window.addEventListener('resize', () => { if (state === 'play' && renderer) { renderer.resize(); engine.resize(renderer.w, renderer.h); } });
    if (!NG.isSupported()) $('btnChooser').title = 'Web Bluetooth needs Chrome or Edge over https/localhost';
    $('buildTag').textContent = 'build ' + BUILD;
    requestAnimationFrame(frame);
}
init();
window.__game = { emg, engine, get renderer() { return renderer; }, setInput: (v) => { input.pointer = false; input.kb = v; }, state: () => state, source: () => source };
