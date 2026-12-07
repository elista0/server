# NGDevices Monitor (web)

A browser version of the MFC monitor, plus `ngdevices.js`, a JavaScript port of NGDevices.dll on Web Bluetooth.

## Run it

Web Bluetooth only works in **Chrome or Edge** (Windows, macOS, Linux, ChromeOS, Android), and only on **https** or **http://localhost**. To run it on your PC:

```
cd ngweb
python -m http.server 8000        # or any static web server
```

Then open http://localhost:8000.

**Add device…** opens the browser's Bluetooth chooser, filtered to TP/WM/WE devices. Add each sensor once. A website can't scan advertisements in the background, so this chooser replaces the scan list of the Windows app.

**Add simulated** adds fake TPS / EMG / EKG / EEG sensors that speak the real protocols. They work in any browser, with no hardware and no API key.

The rest works as in the MFC app:
1. Press **Add selected to session**.
2. Pick a device and press **Connect selected channels**.
3. Use **Start / Pause / Resume / Stop / Release**.
4. Tick **Graph** to open the big graph of a channel.

The wireless link profile (the former API key) is built into the code, so there is no box to fill in.

## Phones and tablets

On a narrow screen the layout becomes three tabs with the title and session status fixed on top and a compact, autoscrolling **Events** strip fixed at the bottom:

- **Setup** - *Add device…* and the simulated-sensor controls for pairing, the paired-devices table, and *Add selected to session*.
- **Channels** - the session-device selector, its channel list, and *Connect selected channels*.
- **Live** - one card per connected channel (sensor, channel, rate, read time, buffer, last value, a full-width 1 s trace and a **Graph** button), plus a single compact row of **icon buttons** (Start ▶, Pause ⏸, Resume ⏵, Stop ⏹, Release ⏏), which live inside this view only.

The app advances you Setup → Channels → Live as you add devices, connect channels and start. Table rows are tappable, the lists scroll with a finger, and the big graph opens full-screen. On a wide screen it stays the single-page desktop layout (devices, channels and events down the left, the full channel table on the right).

Web Bluetooth on mobile works in **Android Chrome**. **iOS does not support Web Bluetooth** in Safari or Chrome, so on an iPhone/iPad only the simulated sensors work (a native wrapper such as Bluefy would be needed for real sensors). Keep the tab in the foreground while recording.

## Notes

- **Wireless mode before connecting:** the EMG/EKG/EEG mode is only known before connecting if the browser can watch advertisements. Chrome needs `chrome://flags/#enable-experimental-web-platform-features` for that. Without it the mode shows `?`, the channel list offers all 8 channels, and the real mode and mask are shown once the first channel connects. EMG channel 0 is then refused.
- **Previously allowed devices** are listed at start-up only when `navigator.bluetooth.getDevices()` is available. Chrome needs the flag `#enable-web-bluetooth-new-permissions-backend` for that.
- **Keep the tab visible while recording.** Browsers slow down the timers of hidden tabs. The TPS buffers hold 5 s and the wireless buffers 10 s.
- **Secrets are in the code.** The wireless link profile (`config.js`) and the TPS decryption keys (`tps/protocol.js`) are assembled in the page, so anyone who can load it can recover them with the browser's developer tools or a BLE sniffer. The scrambling only discourages a casual look. Host the page internally only; real protection needs a challenge-response handshake in the firmware.

## Library (`js/ngdevices/`)

```js
import { NG } from './js/ngdevices/ngdevices.js';

const params = await NG.requestDevice();               // chooser; needs a user click
const session = NG.createSession((device, state) => { /* NG.State.ONLINE, OFFLINE, SYNC, SYNCLOST */ });
session.addDevice(params, 0);                          // handles 0, 1, 2, ...
const { mask } = session.getChannelStatus(0);
const { error, sampleRate, channel } = await session.connectChannel(0, 1);   // first one connects the device
session.start();
const n = session.getAvailableData(channel);
const got = session.getData(channel, float32Array, n);
session.getChannelDt(channel);                         // drift-control error (s)
session.getDeviceBattery(0);                           // { percent, level }
session.pause(); session.resume(); session.stop(); await session.release();
```

Same behaviour as the DLL, function by function:

| Area | Files |
|---|---|
| TPS: decryption, sync, gap counting, physical units | `tps/protocol.js` |
| TPS: rate conversion 256/32/80 Hz | `tps/rateConverter.js` |
| TPS: device, 600 ms sync timeout, reconnect | `tps/device.js` |
| Wireless: SLIP protocol | `wireless/protocol.js` |
| Wireless: handshake, keep-alive, reconnect | `wireless/device.js` |
| Wireless: gap fill, alignment, gains | `wireless/channelProcessor.js` |
| Wireless: rate conversion with the same 8th-order Butterworth filters | `wireless/rateConverter.js`, `butterworth.js` |
| Sync groups, flushes, start alignment, buffers | `session.js` |
| Clock-drift correction | `driftControl.js` |

Checked against the C++ code with the same inputs:
- **Rate converters:** the same number of output samples, with differences of about 1e-6 of the signal.
- **LFSR and accelerometer unpacking:** bit-identical.
- **SC and temperature:** match to about 1e-6.

## Monitor (`js/monitor/`)

- `app.js`: the MonitorDlg logic, with aligned reads every 40 ms.
- `channelView.js`: the canvas table.
- `miniGraph.js`: the 1 s traces.
- `bigGraph.js`: the big graph. It uses the same hook as the MFC app (`onBigGraphShow` / `onBigGraphData` / `onBigGraphHide`). The built-in graph shows 5 s of raw signal with its RMS and the spectrum of the last second. Replace those three functions to use another component.

## Simulator (`js/sim/simulator.js`)

`createSimDevice({ kind: 'TPS' | 'EMG' | 'EKG' | 'EEG', ppm, loss })` returns a fake Bluetooth device:
- **TPS:** encrypted 300 Hz frames.
- **Wireless:** SLIP commands and replies, data frames and motion packets.

It also has:
- `ppm`: a clock error, to see the drift correction work.
- `loss`: packet loss.
- `device.outage(ms)`: takes the device out of range, to test reconnection.
