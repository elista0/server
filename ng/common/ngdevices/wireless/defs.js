// wireless/defs.js - wireless sensor constants (WirelessProtocolDefinitions.h)
export const SLIP_END = 0xC0, SLIP_ESC = 0xDB, SLIP_ESC_END = 0xDC, SLIP_ESC_ESC = 0xDD;
export const SLIP_MAX_PACKET = 4096;
export const CH = { COMMAND: 0x41, EVENT: 0x42, STREAM: 0x43, BATTERY_TEMP: 0x45, GYRO_ACCEL: 0x46 };  // 'A' 'B' 'C' 'E' 'F'
export const SM = { ENABLED: 1, REAL_SAMPLE: 2, NORMAL_SPEED: 4, IGNORE_CHARGER: 8, KEEP_PREV_CONFIG: 0x80 };
export const EVT_SYSTICK = 10;

// Sensor modes = ConfigModel numbers from the advertisement
export const WMode = Object.freeze({ Unknown: -1, EMG: 0, EKG: 1, EEG: 3 });
export function modeFromConfigModel(m) { return m === 0 ? WMode.EMG : m === 1 ? WMode.EKG : m === 3 ? WMode.EEG : WMode.Unknown; }

export const TX_BUFFER_SIZE = 8, LOOP_DELAY = 255, RMS_DIVIDER = 1, RMS_WINDOW = 1;
export const FW_NOTCH_FREQ = -1, FW_HIGHPASS_FREQ = -1, IGNORE_CHARGER = true;
export const SYNC_TIMEOUT_MS = 9000, REOPEN_INTERVAL_MS = 2000;
export const RATE_EMG = 2000, RATE_EXG = 500, RATE_MOTION = 100;
export const ACCEL_GAIN = 0.000244140625, GYRO_GAIN = 0.06103515625;
export function channelGain(mode, ch) {
    switch (mode) {
        case WMode.EMG: return ch === 0 ? 2.0512898 : 0.170940816;
        case WMode.EKG: return ch === 0 ? 15.38467407226563 : 0.001 * 10.25644938151042;
        case WMode.EEG: return ch === 0 ? 0.0 : 0.170940816;
        default: return 1.0;
    }
}
export const MIN_BATTERY_MV = 3450, MAX_BATTERY_MV = 4150;
export const batteryMilliVolts = (raw) => 0.5409836065573771 * raw + 44.836065573770156;
