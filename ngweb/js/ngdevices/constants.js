// constants.js - enums, error codes and GATT profiles (definitions.h / constants.h)

export const Err = Object.freeze({
    SUCCESS: 0, OUT_OF_RANGE: 1, DEVICE_NOT_READY: 2, NOT_FOUND: 3,
    NOT_NOTIFY: 4, INVALID_OPERATION: 5, ERROR_UNKNOWN: 6, OPERATION_TIMEOUT: 7,
});
export const ErrName = ['SUCCESS', 'OUT_OF_RANGE', 'DEVICE_NOT_READY', 'NOT_FOUND',
    'NOT_NOTIFY', 'INVALID_OPERATION', 'ERROR_UNKNOWN', 'OPERATION_TIMEOUT'];

// Device states delivered to the session callback (TTL_TPS_ENCODER_*)
export const State = Object.freeze({ OFFLINE: -1, ONLINE: 2, SYNCLOST: 3, SYNC: 4 });
export const StateName = { [-1]: 'OFFLINE', 2: 'ONLINE', 3: 'SYNCLOST', 4: 'SYNC' };

// TTL_NG_DeviceTypeExtra
export const DeviceType = Object.freeze({ Unknown: 1, AutoDetect: 2, TPS: 4, Wireless: 8 });

// TTL_NGMode (what the scanner reports)
export const Mode = Object.freeze({ TPS: 0, EMG: 1, EEG: 2, ECG: 3, Unknown: -1 });
export const ModeName = { 0: 'TPS', 1: 'EMG', 2: 'EEG', 3: 'EKG', [-1]: '?' };

// TTL_NG_Units (temperature)
export const Units = Object.freeze({ Celsius: 0, Fahrenheit: 1, Kelvin: 2 });

// TTL_NG_TPSChannelsID
export const TPSChannel = Object.freeze({ BVP: 0, SC: 1, TEMPERATURE: 2, ACCX: 3, ACCY: 4, ACCZ: 5 });

// Manufacturer id in the wireless sensors' advertisements ("TT")
export const COMPANY_ID = 21588;

// GATT profiles: the first variant found on the device wins (communicationInterface.h).
const base2 = '-0000-1000-8000-00805f9b34fb';
const baseTps = '-4202-eba1-ed11-5e727adcdef0';
const baseWireless = '-db6a-03bb-7c4a-68f95faf67c0';
export const GattProfile = Object.freeze({
    TPS: [
        { service: '00001854' + base2, notify: '00002b08' + base2, write: '00002b09' + base2, hasWrite: false },
        { service: '0200180d' + baseTps, notify: '02002b08' + baseTps, write: '02002b09' + baseTps, hasWrite: false },
    ],
    Wireless: [
        { service: 'c02d1855' + baseWireless, notify: 'c02d2b0a' + baseWireless, write: 'c02d2b0b' + baseWireless, hasWrite: true },
    ],
});
export const ALL_SERVICES = [...GattProfile.TPS, ...GattProfile.Wireless].map(v => v.service);

// Monotonic milliseconds (GetTickCount64)
export const tickMs = () => performance.now();
