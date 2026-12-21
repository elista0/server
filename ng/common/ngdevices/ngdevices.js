// ngdevices.js - NGDevices for the browser (Web Bluetooth). Public API.
//
//   import { NG } from './ngdevices/ngdevices.js?v=8';
//   const params = await NG.requestDevice();         // browser chooser (needs a user click)
//   const session = NG.createSession((device, state) => ...);   // NG.State.ONLINE / SYNC / ...
//   session.addDevice(params, 0);                    // handles 0, 1, 2, ...
//   const { error, sampleRate, channel } = await session.connectChannel(0, 1);
//   session.start();
//   const n = session.getAvailableData(channel);  session.getData(channel, float32Array, n);
//   session.pause(); session.resume(); session.stop(); await session.release();
//
// Same behaviour as the Windows DLL: TPS decryption and gap counting, wireless handshake and
// supervision, gap fill, rate conversion to 256/32/80 (TPS) and 2048/256/128 Hz (wireless),
// sync groups, start alignment and clock-drift correction.
import { Err, ErrName, State, StateName, DeviceType, Mode, ModeName, Units, TPSChannel, COMPANY_ID, ALL_SERVICES } from './constants.js?v=8';
import { Session } from './session.js?v=8';
import { applyLinkProfile } from './config.js?v=8';

export function isSupported() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
}

// Overrides the negotiated link profile (32 hex characters, dashes allowed). Not normally needed:
// a built-in profile is used unless this is called. '' restores the built-in one.
export function setLinkProfile(token) { return applyLinkProfile(token) ? Err.SUCCESS : Err.OUT_OF_RANGE; }

// Device parameters from a BluetoothDevice (+ optional advertisement data).
export function paramsFromDevice(device, adv) {
    const name = device.name || '';
    const isTps = name.startsWith('TP');
    const p = {
        bluetoothDevice: device,
        Name: name,
        DeviceId: device.id,
        deviceType: isTps ? DeviceType.TPS : DeviceType.Wireless,
        SerialNumber: isTps ? 'TP' + name.slice(3) : name,
        ConfigModel: isTps ? 256 : -1,
        DB: 0,
        BatteryLevel: 0,
        BatteryCharge: 0,
    };
    if (adv) applyAdvertisement(p, adv);
    return p;
}
function applyAdvertisement(p, adv) {
    if (adv.rssi !== undefined && adv.rssi !== null) p.DB = adv.rssi;
    const md = adv.manufacturerData;
    if (md && md.byteLength >= 5 && md.getUint8(0) === 0x57 && md.getUint8(1) === 0x45 && md.getUint8(2) === 0x78) {   // "WEx"
        p.deviceType = DeviceType.Wireless;
        p.ConfigModel = md.getUint8(4);
        p.DeviceSaModel = md.getUint8(3);
        if (md.byteLength >= 10) {
            p.firmwareRevision = [4, 5, 6, 7].map(i => md.getUint8(i)).join('.');
            p.hardwareRevision = String(md.getUint8(9));
        }
    }
}

// Scanner mode (TTL_NGMode) of a device: TPS, EMG, EKG (ECG), EEG or Unknown.
export function modeOf(p) {
    if (p.deviceType === DeviceType.TPS) return Mode.TPS;
    return p.ConfigModel === 0 ? Mode.EMG : p.ConfigModel === 1 ? Mode.ECG : p.ConfigModel === 3 ? Mode.EEG : Mode.Unknown;
}

// Opens the browser's device chooser (TPS and wireless sensors). Must run from a user gesture.
// Resolves to device parameters, or null if the user cancelled.
export async function requestDevice() {
    const filters = [{ namePrefix: 'TP' }, { namePrefix: 'WM' }, { namePrefix: 'WE' }];
    const base = { optionalServices: ALL_SERVICES, optionalManufacturerData: [COMPANY_ID] };
    let device;
    try {
        device = await navigator.bluetooth.requestDevice({ ...base, filters: [...filters, { manufacturerData: [{ companyIdentifier: COMPANY_ID }] }] });
    } catch (e) {
        if (e && e.name === 'TypeError') device = await navigator.bluetooth.requestDevice({ ...base, filters });   // older browser
        else if (e && e.name === 'NotFoundError') return null;                                                     // cancelled
        else throw e;
    }
    const p = paramsFromDevice(device);
    await refreshAdvertisement(p, 2500);
    return p;
}

// Devices this site was allowed to use before (Chrome: needs the "new permissions backend").
export async function getPermittedDevices() {
    if (!navigator.bluetooth || !navigator.bluetooth.getDevices) return [];
    try { return (await navigator.bluetooth.getDevices()).map(d => paramsFromDevice(d)); }
    catch { return []; }
}

// Listens to the device's advertisements for up to timeoutMs (RSSI, wireless mode). Best effort:
// needs watchAdvertisements (Chrome flag "Experimental Web Platform features" on some versions).
export async function refreshAdvertisement(p, timeoutMs = 2500) {
    const device = p.bluetoothDevice;
    if (!device || !device.watchAdvertisements) return false;
    return new Promise(resolve => {
        let done = false;
        const finish = (ok) => {
            if (done) return;
            done = true;
            device.removeEventListener('advertisementreceived', onAdv);
            try { if (device.unwatchAdvertisements) device.unwatchAdvertisements(); } catch { }
            resolve(ok);
        };
        const onAdv = (e) => {
            applyAdvertisement(p, { rssi: e.rssi, manufacturerData: e.manufacturerData && e.manufacturerData.get(COMPANY_ID) });
            if (p.deviceType === DeviceType.TPS || p.ConfigModel !== -1) finish(true);
        };
        device.addEventListener('advertisementreceived', onAdv);
        Promise.resolve(device.watchAdvertisements()).catch(() => finish(false));
        setTimeout(() => finish(false), timeoutMs);
    });
}

export function createSession(onStateChange) { return new Session(onStateChange); }

export const NG = {
    Err, ErrName, State, StateName, DeviceType, Mode, ModeName, Units, TPSChannel,
    isSupported, setLinkProfile, requestDevice, getPermittedDevices, refreshAdvertisement,
    paramsFromDevice, modeOf, createSession,
};
export default NG;
