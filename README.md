# General Components PWA

This folder contains a **PWA** that uses **Web Bluetooth** to communicate with General Components heaters using the same **17-byte ECU command frames** as the Android app (`app/src/main/java/com/heater/generalcomponents/ecu`).

## Supported heaters / protocols

- **Bison / Walrus**: 17-byte ECU frames (Modbus CRC), service/characteristic UUIDs in “BLE UUID profiles” below.

## Run locally

Web Bluetooth + Service Workers require **HTTPS** or **localhost**.

```bash
cd pwa
python3 -m http.server 5173
```

Open `http://localhost:5173` in Chrome/Edge (desktop or Android), click **Connect**, pick your device, then use the dashboard.

## Deploy

Host the `pwa/` folder on any static host that serves over **HTTPS** (required for Bluetooth).

## BLE UUID profiles

- `auto` (default): tries `prod` then `develop`
- `prod`: service `0000fff0-0000-1000-8000-00805f9b34fb`, notify/read `0000fff1-0000-1000-8000-00805f9b34fb`, write `0000fff2-0000-1000-8000-00805f9b34fb`
- `develop`: service `0000ffe0-0000-1000-8000-00805f9b34fb`, notify/read `0000ffe1-0000-1000-8000-00805f9b34fb`, write `0000ffe1-0000-1000-8000-00805f9b34fb`

## Notes / limitations

- iOS browsers (Safari/Chrome) don’t support Web Bluetooth, so direct BLE control won’t work on iPhone/iPad.
- Advanced flows from the Android app (e.g. firmware flashing) are not implemented here.
