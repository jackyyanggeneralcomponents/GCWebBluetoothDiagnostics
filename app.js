import { BleLink } from "./ble.js";
import { lookupFaultDescription } from "./faults.js";
import {
  ECU,
  buildHandshakeCommand,
  buildQuerySerialNumberCommand,
  buildQueryWorkingParamsCommand,
  buildReadSensorsDataCommand,
  buildReadFailureCodesCommand,
  buildClearFailureCodesCommand,
  buildSetWorkingParamsCommand,
  decodeBatteryVoltage,
  bytesToHex,
  encodeLevel1to7,
  parseFrame
} from "./ecu.js";

const PROFILES = Object.freeze({
  auto: {
    label: "auto",
    profiles: [
      {
        label: "prod",
        serviceUuid: "0000fff0-0000-1000-8000-00805f9b34fb",
        notifyCharacteristicUuid: "0000fff1-0000-1000-8000-00805f9b34fb",
        writeCharacteristicUuid: "0000fff2-0000-1000-8000-00805f9b34fb"
      },
      {
        label: "develop",
        serviceUuid: "0000ffe0-0000-1000-8000-00805f9b34fb",
        notifyCharacteristicUuid: "0000ffe1-0000-1000-8000-00805f9b34fb",
        writeCharacteristicUuid: "0000ffe1-0000-1000-8000-00805f9b34fb"
      }
    ]
  },
  prod: {
    label: "prod (fff0/fff1/fff2)",
    serviceUuid: "0000fff0-0000-1000-8000-00805f9b34fb",
    notifyCharacteristicUuid: "0000fff1-0000-1000-8000-00805f9b34fb",
    writeCharacteristicUuid: "0000fff2-0000-1000-8000-00805f9b34fb"
  },
  develop: {
    label: "develop (ffe0/ffe1/ffe1)",
    serviceUuid: "0000ffe0-0000-1000-8000-00805f9b34fb",
    notifyCharacteristicUuid: "0000ffe1-0000-1000-8000-00805f9b34fb",
    writeCharacteristicUuid: "0000ffe1-0000-1000-8000-00805f9b34fb"
  }
});

const PRODUCT = Object.freeze({
  // Protocol PDF "Product Version Table": Bison = air heating, Walrus = water heating.
  BISON: new Set([0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19]),
  WALRUS: new Set([0x01, 0x02, 0x03, 0x04, 0x0d, 0x0e, 0x0f, 0x10, 0x11])
});

const PREFS_KEY = "gc_ble_pwa_prefs_v1";

/** @type {BleLink|null} */
let ble = null;

/** @type {number|null} */
let pollTimer = null;

/** @type {number|null} */
let logPollTimer = null;

/** @type {number|null} */
let connectedAtMs = null;

/** @type {number|null} */
let connectedUiTimer = null;

/** @type {Promise<void>} */
let sendLock = Promise.resolve();

/** @type {Map<number, {resolve: (v: any) => void, reject: (e: any) => void, timeout: number}>} */
const pendingByCid = new Map();

/** @type {BeforeInstallPromptEvent|null} */
let installPrompt = null;

/** @type {BluetoothDevice[]} */
let knownDevices = [];

let bleAllowed = true;

const prefs = loadPrefs();

const state = {
  handshake: null,
  serialNumber: null,
  workingParams: null,
  sensors: null,
  failureCodes: null,
  log: []
};

const logSession = {
  phase: /** @type {"idle" | "running" | "stopped" | "completed" | "disconnected"} */ ("idle"),
  startMs: 0,
  durationMs: 0,
  samples: /** @type {Array<Record<string, any>>} */ ([])
};

const els = {
  toastHost: byId("toastHost"),
  install: byId("install"),
  compatBanner: byId("compatBanner"),
  dashboard: byId("dashboard"),

  profile: byId("profile"),
  batteryVoltageMode: byId("batteryVoltageMode"),
  controlSet: byId("controlSet"),
  uuids: byId("uuids"),
  customUuids: byId("customUuids"),
  customServiceUuid: byId("customServiceUuid"),
  customNotifyUuid: byId("customNotifyUuid"),
  customWriteUuid: byId("customWriteUuid"),

  connect: byId("connect"),
  disconnect: byId("disconnect"),
  refreshKnown: byId("refreshKnown"),
  knownDevices: byId("knownDevices"),
  knownList: byId("knownList"),
  statusDot: byId("statusDot"),
  statusText: byId("statusText"),
  deviceText: byId("deviceText"),

  handshake: byId("handshake"),
  serial: byId("serial"),
  queryWorking: byId("queryWorking"),
  readSensors: byId("readSensors"),
  clearFaults: byId("clearFaults"),
  readFaults: byId("readFaults"),
  autoPoll: byId("autoPoll"),

  productHint: byId("productHint"),
  deviceName: byId("deviceName"),
  deviceSerial: byId("deviceSerial"),
  deviceVersions: byId("deviceVersions"),
  deviceConnectedFor: byId("deviceConnectedFor"),
  deviceRuntimeHours: byId("deviceRuntimeHours"),
  deviceRuntimeMinutes: byId("deviceRuntimeMinutes"),
  deviceIgnitions: byId("deviceIgnitions"),

  statusModeLabel: byId("statusModeLabel"),
  statusHostLabel: byId("statusHostLabel"),
  statusTempLabel: byId("statusTempLabel"),
  statusLevelLabel: byId("statusLevelLabel"),

  statusMode: byId("statusMode"),
  statusHost: byId("statusHost"),
  statusTemp: byId("statusTemp"),
  statusLevel: byId("statusLevel"),

  sensorInletLabel: byId("sensorInletLabel"),
  sensorAmbientLabel: byId("sensorAmbientLabel"),
  sensorHousingLabel: byId("sensorHousingLabel"),
  sensorVoltageLabel: byId("sensorVoltageLabel"),
  sensorGlowLabel: byId("sensorGlowLabel"),
  sensorPumpLabel: byId("sensorPumpLabel"),
  sensorFanLabel: byId("sensorFanLabel"),
  sensorFaultLabel: byId("sensorFaultLabel"),

  sensorInlet: byId("sensorInlet"),
  sensorAmbient: byId("sensorAmbient"),
  sensorHousing: byId("sensorHousing"),
  sensorVoltage: byId("sensorVoltage"),
  sensorGlow: byId("sensorGlow"),
  sensorPump: byId("sensorPump"),
  sensorFan: byId("sensorFan"),
  sensorFault: byId("sensorFault"),

  faultCurrent: byId("faultCurrent"),
  faultList: byId("faultList"),

  logHours: byId("logHours"),
  logMinutes: byId("logMinutes"),
  startLog: byId("startLog"),
  stopLog: byId("stopLog"),
  downloadLog: byId("downloadLog"),
  logStatus: byId("logStatus"),
  logProgressText: byId("logProgressText"),
  logSamples: byId("logSamples"),
  logProgress: byId("logProgress"),

  bisonControls: byId("bisonControls"),
  walrusControls: byId("walrusControls"),
  setpointControls: byId("setpointControls"),
  controlsSeparator: byId("controlsSeparator"),
  fanControls: byId("fanControls"),
  controlsHint: byId("controlsHint"),

  cmdOff: byId("cmdOff"),
  setpointTemp: byId("setpointTemp"),
  cmdSetpoint: byId("cmdSetpoint"),

  warmAirLevel: byId("warmAirLevel"),
  warmAirLevelText: byId("warmAirLevelText"),
  cmdWarmAir: byId("cmdWarmAir"),

  walrusTemp: byId("walrusTemp"),
  walrusPower: byId("walrusPower"),
  cmdWalrus: byId("cmdWalrus"),

  fanLevel: byId("fanLevel"),
  fanLevelText: byId("fanLevelText"),
  cmdFan: byId("cmdFan"),

  handshakeOut: byId("handshakeOut"),
  workingOut: byId("workingOut"),
  sensorsOut: byId("sensorsOut"),
  logOut: byId("logOut")
};

bootstrap().catch((e) => {
  addLog(`Fatal: ${String(e?.message || e)}`);
  toast({ title: "Error", body: String(e?.message || e), kind: "error" });
  console.error(e);
});

async function bootstrap() {
  applyPrefsToUi();
  setupInstall();
  updateCompatibilityBanner();

  updateUuidUi();
  els.profile.addEventListener("change", () => {
    prefs.profile = String(els.profile.value);
    persistPrefs();
    updateUuidUi();
  });
  els.batteryVoltageMode.addEventListener("change", () => {
    prefs.batteryVoltageMode = String(els.batteryVoltageMode.value);
    persistPrefs();
    render();
  });
  els.controlSet.addEventListener("change", () => {
    prefs.controlSet = String(els.controlSet.value);
    persistPrefs();
    render();
  });
  els.customServiceUuid.addEventListener("change", () => {
    prefs.customServiceUuid = String(els.customServiceUuid.value || "").trim();
    persistPrefs();
    updateUuidUi();
  });
  els.customNotifyUuid.addEventListener("change", () => {
    prefs.customNotifyCharacteristicUuid = String(els.customNotifyUuid.value || "").trim();
    persistPrefs();
    updateUuidUi();
  });
  els.customWriteUuid.addEventListener("change", () => {
    prefs.customWriteCharacteristicUuid = String(els.customWriteUuid.value || "").trim();
    persistPrefs();
    updateUuidUi();
  });

  els.warmAirLevel.addEventListener("input", () => {
    els.warmAirLevelText.textContent = String(els.warmAirLevel.value);
  });
  els.fanLevel.addEventListener("input", () => {
    els.fanLevelText.textContent = String(els.fanLevel.value);
  });

  els.connect.addEventListener("click", async () => {
    try {
      await connectNew();
    } catch (e) {
      addLog(`Connect failed: ${String(e?.message || e)}`);
      toast({ title: "Connect failed", body: String(e?.message || e), kind: "error" });
      console.error(e);
      setDisconnectedUi();
    }
  });

  els.disconnect.addEventListener("click", () => {
    disconnect("user");
  });

  els.refreshKnown.addEventListener("click", () => {
    void refreshKnownDevices();
  });

  els.knownList.addEventListener("click", async (ev) => {
    const target = /** @type {HTMLElement} */ (ev.target);
    const button = target.closest("button[data-device-id]");
    if (!button) return;
    const id = button.getAttribute("data-device-id");
    const device = knownDevices.find((d) => d.id === id);
    if (!device) return;
    await safeAction(async () => {
      await connectKnown(device);
    });
  });

  els.handshake.addEventListener("click", async () => {
    await safeAction(async () => {
      await tx(buildHandshakeCommand(), { expectCid: ECU.CIDS.HANDSHAKE, timeoutMs: 2500, retries: 5 });
    });
  });

  els.serial.addEventListener("click", async () => {
    await safeAction(async () => {
      const res = await tx(buildQuerySerialNumberCommand(), {
        expectCid: ECU.CIDS.SERIAL_NUMBER,
        timeoutMs: 2500,
        retries: 2
      });
      state.serialNumber = res?.serialNumber ?? null;
      render();
    });
  });

  els.queryWorking.addEventListener("click", async () => {
    await safeAction(async () => {
      await tx(buildQueryWorkingParamsCommand(), { expectCid: ECU.CIDS.WORKING_PARAMS, timeoutMs: 2500, retries: 2 });
    });
  });

  els.readSensors.addEventListener("click", async () => {
    await safeAction(async () => {
      await tx(buildReadSensorsDataCommand(), { expectCid: ECU.CIDS.SENSOR_READ, timeoutMs: 2500, retries: 2 });
    });
  });

  els.readFaults.addEventListener("click", async () => {
    await safeAction(async () => {
      await tx(buildReadFailureCodesCommand(), { expectCid: ECU.CIDS.READ_FAILURE, timeoutMs: 2500, retries: 2 });
    });
  });

  els.clearFaults.addEventListener("click", async () => {
    await safeAction(async () => {
      await tx(buildClearFailureCodesCommand(), { expectCid: ECU.CIDS.CLEAR_FAULT, timeoutMs: 2500, retries: 2 });
      // Refresh state after a successful clear.
      try {
        await tx(buildReadFailureCodesCommand(), { expectCid: ECU.CIDS.READ_FAILURE, timeoutMs: 2500, retries: 1 });
      } catch {
        // ignore
      }
      try {
        await tx(buildReadSensorsDataCommand(), { expectCid: ECU.CIDS.SENSOR_READ, timeoutMs: 2500, retries: 1 });
      } catch {
        // ignore
      }
    });
  });

  els.autoPoll.addEventListener("change", () => {
    if (logSession.phase === "running") {
      toast({ title: "Logging active", body: "Stop logging before changing Live update.", kind: "info" });
      els.autoPoll.checked = Boolean(prefs.autoPoll);
      return;
    }
    prefs.autoPoll = Boolean(els.autoPoll.checked);
    persistPrefs();
    if (!ble?.isConnected()) {
      if (els.autoPoll.checked) {
        toast({ title: "Live update", body: "Connect to a device first.", kind: "info" });
        els.autoPoll.checked = false;
        prefs.autoPoll = false;
        persistPrefs();
      }
      return;
    }
    if (els.autoPoll.checked) startPolling();
    else stopPolling();
  });

  els.cmdOff.addEventListener("click", async () => {
    await safeAction(async () => {
      await tx(buildSetWorkingParamsCommand({ workingMode: ECU.WORKING_MODES.SHUTDOWN, temperature: 0x00, level: 0x00 }), {
        expectCid: ECU.CIDS.WORKING_MODE,
        timeoutMs: 2500,
        retries: 3
      });
    });
  });

  els.logHours.addEventListener("input", () => updateLoggingUi());
  els.logMinutes.addEventListener("input", () => updateLoggingUi());
  els.startLog.addEventListener("click", async () => {
    await safeAction(async () => {
      await startLogging();
    });
  });
  els.stopLog.addEventListener("click", () => stopLogging("user"));
  els.downloadLog.addEventListener("click", () => downloadLogCsv());

  els.cmdSetpoint.addEventListener("click", async () => {
    await safeAction(async () => {
      const t = clampByte(Number(els.setpointTemp.value));
      await tx(buildSetWorkingParamsCommand({ workingMode: ECU.WORKING_MODES.TEMPERING, temperature: t, level: 0x00 }), {
        expectCid: ECU.CIDS.WORKING_MODE,
        timeoutMs: 2500,
        retries: 3
      });
    });
  });

  els.cmdWarmAir.addEventListener("click", async () => {
    await safeAction(async () => {
      const level = encodeLevel1to7(Number(els.warmAirLevel.value));
      await tx(buildSetWorkingParamsCommand({ workingMode: ECU.WORKING_MODES.WARM_POWER, temperature: 0x00, level }), {
        expectCid: ECU.CIDS.WORKING_MODE,
        timeoutMs: 2500,
        retries: 3
      });
    });
  });

  els.cmdWalrus.addEventListener("click", async () => {
    await safeAction(async () => {
      const t = clampByte(Number(els.walrusTemp.value));
      const power = clampByte(Number(els.walrusPower.value));
      await tx(buildSetWorkingParamsCommand({ workingMode: ECU.WORKING_MODES.WARM_POWER, temperature: t, level: power }), {
        expectCid: ECU.CIDS.WORKING_MODE,
        timeoutMs: 2500,
        retries: 3
      });
    });
  });

  els.cmdFan.addEventListener("click", async () => {
    await safeAction(async () => {
      const level = encodeLevel1to7(Number(els.fanLevel.value));
      await tx(buildSetWorkingParamsCommand({ workingMode: ECU.WORKING_MODES.VENTILATION, temperature: 0x00, level }), {
        expectCid: ECU.CIDS.WORKING_MODE,
        timeoutMs: 2500,
        retries: 3
      });
    });
  });

  // Best-effort SW registration (works on https/localhost).
  if ("serviceWorker" in navigator) {
    try {
      const reg = await navigator.serviceWorker.register("./sw.js");

      // Ensure updates get picked up quickly (especially for installed PWAs).
      try {
        void reg.update();
      } catch {
        // ignore
      }

      let reloaded = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (reloaded) return;
        reloaded = true;
        window.location.reload();
      });
    } catch {
      // ignore
    }
  }

  await refreshKnownDevices();
  render();
}

async function connectNew() {
  disconnect("reconnect");

  const setting = getBleSetting();
  addLog(`BLE profile: ${setting.label}`);
  ble = createBleLink(setting);

  setConnectingUi();
  await ble.requestAndConnect();

  setConnectedUi();
  await initEcuDevice();

  if (prefs.autoPoll) {
    els.autoPoll.checked = true;
    startPolling();
  }

  await refreshKnownDevices();
  render();
}

/**
 * @param {BluetoothDevice} device
 */
async function connectKnown(device) {
  disconnect("reconnect");

  const setting = getBleSetting();
  addLog(`Connecting to known device (${device.name || "unnamed"}) using profile: ${setting.label}`);
  ble = createBleLink(setting);
  setConnectingUi();
  await ble.connectToDevice(device);
  setConnectedUi();

  await initEcuDevice();

  if (prefs.autoPoll) {
    els.autoPoll.checked = true;
    startPolling();
  }

  render();
}

async function initEcuDevice() {
  const handshake = await tx(buildHandshakeCommand(), { expectCid: ECU.CIDS.HANDSHAKE, timeoutMs: 1200, retries: 2 });
  state.handshake = handshake ?? null;

  // Serial is optional (some firmwares may not support it); don't fail connect on it.
  try {
    const res = await tx(buildQuerySerialNumberCommand(), { expectCid: ECU.CIDS.SERIAL_NUMBER, timeoutMs: 2500, retries: 1 });
    state.serialNumber = res?.serialNumber ?? null;
  } catch {
    // ignore
  }

  const wp = await tx(buildQueryWorkingParamsCommand(), { expectCid: ECU.CIDS.WORKING_PARAMS, timeoutMs: 2500, retries: 2 });
  state.workingParams = wp ?? null;

  const sensors = await tx(buildReadSensorsDataCommand(), { expectCid: ECU.CIDS.SENSOR_READ, timeoutMs: 2500, retries: 2 });
  state.sensors = sensors ?? null;

  // Fault history (0x08) is only needed occasionally, but read once on connect for a complete dashboard.
  try {
    const fc = await tx(buildReadFailureCodesCommand(), { expectCid: ECU.CIDS.READ_FAILURE, timeoutMs: 2500, retries: 1 });
    state.failureCodes = fc ?? null;
  } catch {
    // ignore
  }
}

function disconnect(reason) {
  stopPolling({ resetCheckbox: true });
  stopLogging("disconnected");
  stopConnectedTimer();
  for (const [cid, pending] of pendingByCid.entries()) {
    clearTimeout(pending.timeout);
    pending.reject(new Error(`Disconnected (${reason}) while waiting for CID 0x${cid.toString(16)}`));
  }
  pendingByCid.clear();

  try {
    ble?.disconnect();
  } catch {
    // ignore
  }
  ble = null;
  state.handshake = null;
  state.serialNumber = null;
  state.workingParams = null;
  state.sensors = null;
  state.failureCodes = null;
  setDisconnectedUi();
  render();
}

async function pollCycle({ timeoutMs = 2500, retries = 1 } = {}) {
  const wp = await tx(buildQueryWorkingParamsCommand(), { expectCid: ECU.CIDS.WORKING_PARAMS, timeoutMs, retries });
  const sensors = await tx(buildReadSensorsDataCommand(), { expectCid: ECU.CIDS.SENSOR_READ, timeoutMs, retries });
  maybeAppendLogSample({ wp, sensors });
}

function startPolling() {
  stopPolling();
  if (!ble?.isConnected()) return;
  pollTimer = window.setInterval(() => {
    void safeAction(async () => {
      await pollCycle({ timeoutMs: 2500, retries: 1 });
    });
  }, 2000);
}

function stopPolling({ resetCheckbox = false } = {}) {
  if (pollTimer != null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (resetCheckbox) els.autoPoll.checked = false;
}

/**
 * @param {Uint8Array} frame
 */
function onFrame(frame) {
  const hex = bytesToHex(frame);
  const parsed = parseFrame(frame);

  if (!parsed) {
    addLog(`RX ${hex} (unparsed)`);
    return;
  }

  addLog(`RX ${hex} (${parsed.type}${parsed.crcOk === false ? ", CRC mismatch" : ""})`);

  switch (parsed.type) {
    case "handshake":
      state.handshake = parsed;
      break;
    case "workingParams":
      state.workingParams = parsed;
      break;
    case "sensors":
      state.sensors = parsed;
      break;
    case "failureCodes":
      state.failureCodes = parsed;
      break;
    case "clearFault":
      state.failureCodes = null;
      break;
    case "serialNumber":
      state.serialNumber = parsed.serialNumber;
      break;
    default:
      break;
  }

  const pending = pendingByCid.get(parsed.cid);
  if (pending) {
    clearTimeout(pending.timeout);
    pendingByCid.delete(parsed.cid);
    pending.resolve(parsed);
  }

  render();
}

/**
 * Sends bytes and optionally waits for a response with a specific CID.
 * Serializes all sends to avoid overlapping pending handlers.
 *
 * @param {Uint8Array} frame
 * @param {object} opts
 * @param {number} [opts.expectCid]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.retries]
 */
function tx(frame, opts = {}) {
  const expectCid = opts.expectCid ?? (frame[1] & 0xff);
  const timeoutMs = opts.timeoutMs ?? 2500;
  const retries = opts.retries ?? (frame.meta?.retries ?? 1);

  if (!ble?.isConnected()) throw new Error("Not connected.");

  const task = async () => {
    let lastError = null;
    for (let attempt = 1; attempt <= retries; attempt++) {
      addLog(`TX ${bytesToHex(frame)} (attempt ${attempt}/${retries})`);
      try {
        return await writeAndWait(frame, { expectCid, timeoutMs });
      } catch (e) {
        lastError = e;
        addLog(`TX failed: ${String(e?.message || e)}`);
        if (attempt === retries) throw e;
      }
    }
    throw lastError ?? new Error("TX failed");
  };

  const run = sendLock.then(task, task);
  sendLock = run.then(
    () => {},
    () => {}
  );
  return run;
}

/**
 * @param {Uint8Array} frame
 * @param {object} opts
 * @param {number} opts.expectCid
 * @param {number} opts.timeoutMs
 */
async function writeAndWait(frame, { expectCid, timeoutMs }) {
  // Clean any old waiter for this CID (shouldn't happen due to send serialization).
  const existing = pendingByCid.get(expectCid);
  if (existing) {
    clearTimeout(existing.timeout);
    existing.reject(new Error(`Overlapped waiter for CID 0x${expectCid.toString(16)}`));
    pendingByCid.delete(expectCid);
  }

  /** @type {(v:any) => void} */
  let resolve;
  /** @type {(e:any) => void} */
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  const timeout = window.setTimeout(() => {
    pendingByCid.delete(expectCid);
    reject(new Error(`Timeout waiting for CID 0x${expectCid.toString(16)}`));
  }, timeoutMs);

  pendingByCid.set(expectCid, { resolve, reject, timeout });

  try {
    try {
      await ble.write(frame);
    } catch (e) {
      clearTimeout(timeout);
      pendingByCid.delete(expectCid);
      reject(e);
      throw e;
    }
    return await promise;
  } finally {
    // In success case, onFrame already cleared the waiter.
  }
}

async function safeAction(fn) {
  try {
    await fn();
  } catch (e) {
    addLog(`Error: ${String(e?.message || e)}`);
    toast({ title: "Error", body: String(e?.message || e), kind: "error" });
    console.error(e);
  }
}

function render() {
  const isConnected = Boolean(ble?.isConnected());
  const productType = getProductType(state.handshake);
  const ecuDerived = deriveEcuSensors(state.sensors, state.workingParams);

  const pvText =
    typeof state.handshake?.productVersionHeater === "number" ? `pv=${hexByte(state.handshake.productVersionHeater)}` : "";
  els.productHint.textContent = productType ? `Detected: ${productType}${pvText ? ` (${pvText})` : ""}` : "—";

  els.deviceName.textContent = ble?.device?.name || "—";
  els.deviceSerial.textContent = state.serialNumber || "—";
  els.deviceVersions.textContent = state.handshake
    ? `heater pv=${hexByte(state.handshake.productVersionHeater)} sw=${hexByte(state.handshake.softwareVersionHeater)} • controller pv=${hexByte(state.handshake.productVersionController)} sw=${hexByte(state.handshake.softwareVersionController)} • lcd=${hexByte(state.handshake.lcdProgram)}`
    : "—";
  els.deviceConnectedFor.textContent = connectedAtMs ? formatHms(Date.now() - connectedAtMs) : "00:00:00";

  // Labels
  els.statusModeLabel.textContent = "Mode";
  els.statusHostLabel.textContent = "Host state";
  els.statusTempLabel.textContent = "Setpoint";
  els.statusLevelLabel.textContent = "Level";

  els.sensorInletLabel.textContent = "Inlet";
  els.sensorAmbientLabel.textContent = "Ambient";
  els.sensorHousingLabel.textContent = "Housing";
  els.sensorVoltageLabel.textContent = "Battery (V)";
  els.sensorGlowLabel.textContent = "Glow";
  els.sensorPumpLabel.textContent = "Pump period";
  els.sensorFanLabel.hidden = false;
  els.sensorFan.hidden = false;
  els.sensorFanLabel.textContent = "Fan (rpm)";
  els.sensorFaultLabel.textContent = "Fault";

  // Device/runtime/status
  const wp = state.workingParams;
  els.deviceRuntimeHours.textContent = wp ? `${wp.workingHours} h` : "—";
  els.deviceRuntimeMinutes.textContent = wp ? `${wp.workingMinutes} min` : "—";
  els.deviceIgnitions.textContent = wp ? `${wp.ignitions}` : "—";
  els.statusMode.textContent = wp ? formatWorkingMode(wp.workingMode) : "—";
  els.statusHost.textContent = wp ? formatHostStatus(wp.hostStatus) : "—";
  els.statusTemp.textContent = wp ? `${wp.temperature}°` : "—";
  els.statusLevel.textContent = wp ? formatLevel(productType, wp.levelRaw, wp.levelReadable) : "—";

  // Sensors + fault summary
  const s = state.sensors;
  const battery = s ? getBatteryReading(s.voltageRaw) : null;
  els.sensorInlet.textContent = s ? `${s.inletTemperature}°C` : "—";
  els.sensorAmbient.textContent = s ? `${s.ambientTemperature}°C` : "—";
  els.sensorHousing.textContent = s ? `${s.housingTemperature}°C` : "—";
  els.sensorVoltage.textContent = battery ? `${formatVolts(battery.volts)}` : "—";
  els.sensorGlow.textContent = ecuDerived ? `${ecuDerived.glowDutyPercent}%` : s ? `${s.hotPlugDutyCyclePercent}%` : "—";
  els.sensorPump.textContent = s ? `${s.pumpPeriodMs} ms` : "—";
  els.sensorFan.textContent = ecuDerived ? `${ecuDerived.fanRpm} rpm` : s ? `${s.fanSpeedRpm} rpm` : "—";
  els.sensorFault.textContent = s ? (s.hasFailure ? `${s.faultCategory}: ${hexByte(s.currentFailureRaw)}` : "OK") : "—";

  els.faultCurrent.textContent = s ? (s.hasFailure ? `${s.faultCategory}: ${hexByte(s.currentFailureRaw)}` : "OK") : "—";

  renderFailureCodesList(productType);

  // Show only the relevant control set once the heater type is detected.
  const detectedMode = productType === "Bison" ? "bison" : productType === "Walrus" ? "walrus" : "unknown";
  const controlsMode = isControlSetOverride(prefs.controlSet) ? prefs.controlSet : detectedMode;

  if (controlsMode === "bison") {
    els.controlsHint.hidden = true;
    els.setpointControls.hidden = false;
    els.controlsSeparator.hidden = false;
    els.bisonControls.hidden = false;
    els.fanControls.hidden = false;
    els.walrusControls.hidden = true;
  } else if (controlsMode === "walrus") {
    els.controlsHint.hidden = true;
    els.setpointControls.hidden = true;
    els.controlsSeparator.hidden = true;
    els.bisonControls.hidden = true;
    els.fanControls.hidden = true;
    els.walrusControls.hidden = false;
  } else {
    els.setpointControls.hidden = true;
    els.controlsSeparator.hidden = true;
    els.bisonControls.hidden = true;
    els.fanControls.hidden = true;
    els.walrusControls.hidden = true;
    els.controlsHint.hidden = false;

    if (!isConnected) {
      els.controlsHint.textContent = "Connect to a heater to unlock controls.";
    } else if (!state.handshake) {
      els.controlsHint.textContent = "Connected — detecting heater type…";
    } else {
      els.controlsHint.textContent = "Unknown heater type. See Diagnostics → Handshake.";
    }
  }

  // Diagnostics
  const handshake = state.handshake;
  els.handshakeOut.textContent = handshake
    ? JSON.stringify(
        {
          ...handshake,
          productType: productType ?? "Unknown"
        },
        null,
        2
      )
    : "—";
  els.workingOut.textContent = wp ? JSON.stringify(wp, null, 2) : "—";
  els.sensorsOut.textContent = s ? JSON.stringify(cleanSensorsForDisplay(s, battery, ecuDerived), null, 2) : "—";

  els.logOut.textContent = state.log.join("\n") || "—";
  updateLoggingUi();
}

function addLog(line) {
  const timestamp = new Date().toISOString().slice(11, 19);
  state.log.push(`${timestamp} ${line}`);
  if (state.log.length > 250) state.log.splice(0, state.log.length - 250);
  els.logOut.textContent = state.log.join("\n") || "—";
}

function setConnectingUi() {
  els.statusText.textContent = "Connecting…";
  els.deviceText.textContent = "";
  els.statusDot.classList.remove("ok");

  els.dashboard.hidden = true;
  stopConnectedTimer();
  els.connect.disabled = true;
  els.disconnect.disabled = false;
  els.refreshKnown.disabled = true;
  setActionButtonsEnabled(false);
}

function setConnectedUi() {
  els.statusText.textContent = "Connected";
  const name = ble?.device?.name ? `${ble.device.name}` : "(unnamed device)";
  const active = ble?.getActiveProfile?.();
  const profileLabel = active?.label ? ` • ${active.label}` : "";
  els.deviceText.textContent = `${name}${profileLabel}`;
  els.statusDot.classList.add("ok");

  els.dashboard.hidden = false;
  startConnectedTimer();
  els.connect.disabled = true;
  els.disconnect.disabled = false;
  els.refreshKnown.disabled = false;
  setActionButtonsEnabled(true);
}

function setDisconnectedUi() {
  els.statusText.textContent = "Disconnected";
  els.deviceText.textContent = "";
  els.statusDot.classList.remove("ok");

  els.dashboard.hidden = true;
  stopConnectedTimer();
  els.connect.disabled = !bleAllowed;
  els.disconnect.disabled = true;
  els.refreshKnown.disabled = false;
  setActionButtonsEnabled(false);
}

function setActionButtonsEnabled(enabled) {
  els.handshake.disabled = !enabled;
  els.serial.disabled = !enabled;
  els.queryWorking.disabled = !enabled;
  els.readSensors.disabled = !enabled;
  els.readFaults.disabled = !enabled;
  els.clearFaults.disabled = !enabled;

  els.cmdOff.disabled = !enabled;
  els.cmdSetpoint.disabled = !enabled;
  els.cmdWarmAir.disabled = !enabled;
  els.cmdWalrus.disabled = !enabled;
  els.cmdFan.disabled = !enabled;
}

async function startLogging() {
  if (!ble?.isConnected()) throw new Error("Not connected.");

  const durationMs = readLogDurationMs({ writeBack: true });
  if (durationMs <= 0) {
    toast({ title: "Logging", body: "Choose a duration greater than 0 minutes.", kind: "info" });
    return;
  }

  logSession.phase = "running";
  logSession.startMs = Date.now();
  logSession.durationMs = durationMs;
  logSession.samples = [];

  if (logPollTimer != null) {
    clearInterval(logPollTimer);
    logPollTimer = null;
  }

  updateLoggingUi();

  // If live update is running, piggyback on that poll cycle.
  if (pollTimer != null) {
    if (state.workingParams && state.sensors) {
      maybeAppendLogSample({ wp: state.workingParams, sensors: state.sensors });
    }
    return;
  }

  // Take an immediate sample, then continue every 2s.
  void safeAction(async () => {
    await pollCycle({ timeoutMs: 2500, retries: 1 });
  });

  logPollTimer = window.setInterval(() => {
    void safeAction(async () => {
      await pollCycle({ timeoutMs: 2500, retries: 1 });
    });
  }, 2000);
}

function stopLogging(reason) {
  if (logSession.phase !== "running") {
    if (reason === "disconnected" && logSession.samples.length) {
      logSession.phase = "disconnected";
      updateLoggingUi();
    }
    return;
  }

  if (logPollTimer != null) {
    clearInterval(logPollTimer);
    logPollTimer = null;
  }

  if (reason === "complete") logSession.phase = "completed";
  else if (reason === "disconnected") logSession.phase = "disconnected";
  else logSession.phase = "stopped";

  updateLoggingUi();
}

function maybeAppendLogSample({ wp, sensors }) {
  if (logSession.phase !== "running") return;
  if (!sensors || sensors.type !== "sensors") return;

  const now = Date.now();
  const elapsedMs = Math.max(0, now - logSession.startMs);
  const productType = getProductType(state.handshake);
  const battery = getBatteryReading(sensors.voltageRaw);
  const derived = deriveEcuSensors(sensors, wp);

  logSession.samples.push({
    timestamp: new Date(now).toISOString(),
    connectedFor: connectedAtMs ? formatHms(now - connectedAtMs) : "",
    logElapsed: formatHms(elapsedMs),
    deviceName: ble?.device?.name || "",
    serial: state.serialNumber || "",
    productType: productType || "",
    workingMode: wp ? formatWorkingMode(wp.workingMode) : "",
    hostStatus: wp ? formatHostStatus(wp.hostStatus) : "",
    setpointC: wp ? wp.temperature : "",
    level: wp ? (productType === "Bison" ? wp.levelReadable : wp.levelRaw) : "",
    runtimeHours: wp ? wp.workingHours : "",
    runtimeMinutes: wp ? wp.workingMinutes : "",
    ignitions: wp ? wp.ignitions : "",
    inletC: sensors.inletTemperature,
    ambientC: sensors.ambientTemperature,
    housingC: sensors.housingTemperature,
    batteryV: battery?.volts ?? "",
    batteryMode: battery?.modeUsed ?? "",
    glowDutyPct: derived ? derived.glowDutyPercent : sensors.hotPlugDutyCyclePercent,
    pumpPeriodMs: sensors.pumpPeriodMs,
    fanRpm: derived ? derived.fanRpm : sensors.fanSpeedRpm,
    faultCategory: sensors.hasFailure ? sensors.faultCategory : "",
    faultCode: sensors.hasFailure ? hexByte(sensors.currentFailureRaw) : ""
  });

  updateLoggingUi();

  if (elapsedMs >= logSession.durationMs) {
    stopLogging("complete");
  }
}

function updateLoggingUi() {
  const connected = Boolean(ble?.isConnected());
  const durationMs = readLogDurationMs({ writeBack: false });
  const hasSamples = logSession.samples.length > 0;
  const running = logSession.phase === "running";

  els.autoPoll.disabled = running;

  els.logHours.disabled = !connected || running;
  els.logMinutes.disabled = !connected || running;

  els.startLog.disabled = !connected || running || durationMs <= 0;
  els.stopLog.disabled = !connected || !running;
  els.downloadLog.disabled = running || !hasSamples;

  els.logSamples.textContent = String(logSession.samples.length);

  if (!connected) {
    els.logStatus.textContent = "Idle";
    els.logProgressText.textContent = "—";
    els.logProgress.value = 0;
    return;
  }

  if (running) {
    const now = Date.now();
    const elapsed = Math.max(0, now - logSession.startMs);
    const clamped = Math.min(elapsed, logSession.durationMs);
    const pct = logSession.durationMs > 0 ? Math.round((clamped / logSession.durationMs) * 100) : 0;
    els.logStatus.textContent = pollTimer != null ? "Running (live update)" : "Running";
    els.logProgressText.textContent = `${formatHms(clamped)} / ${formatHms(logSession.durationMs)}`;
    els.logProgress.value = Math.max(0, Math.min(100, pct));
    return;
  }

  if (logSession.phase === "completed") {
    els.logStatus.textContent = "Completed";
    els.logProgress.value = 100;
  } else if (logSession.phase === "stopped") {
    els.logStatus.textContent = "Stopped";
    els.logProgress.value = 0;
  } else if (logSession.phase === "disconnected") {
    els.logStatus.textContent = "Disconnected";
    els.logProgress.value = 0;
  } else {
    els.logStatus.textContent = "Idle";
    els.logProgress.value = 0;
  }

  els.logProgressText.textContent = hasSamples ? `${logSession.samples.length} samples` : "—";
}

function readLogDurationMs({ writeBack = true } = {}) {
  const rawHours = Number(els.logHours.value);
  const rawMinutes = Number(els.logMinutes.value);

  const hours = Number.isFinite(rawHours) ? Math.max(0, Math.min(24, Math.floor(rawHours))) : 0;
  const minutes = Number.isFinite(rawMinutes) ? Math.max(0, Math.min(59, Math.floor(rawMinutes))) : 0;

  if (writeBack) {
    els.logHours.value = String(hours);
    els.logMinutes.value = String(minutes);
  }

  return (hours * 3600 + minutes * 60) * 1000;
}

function downloadLogCsv() {
  if (!logSession.samples.length) return;
  const csv = buildCsv(logSession.samples);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);

  const name = String(ble?.device?.name || "gc-heater").replace(/[^\w.-]+/g, "_");
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `${name}_log_${ts}.csv`;

  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2500);
}

function buildCsv(samples) {
  const columns = [
    "timestamp",
    "connectedFor",
    "logElapsed",
    "deviceName",
    "serial",
    "productType",
    "workingMode",
    "hostStatus",
    "setpointC",
    "level",
    "runtimeHours",
    "runtimeMinutes",
    "ignitions",
    "inletC",
    "ambientC",
    "housingC",
    "batteryV",
    "batteryMode",
    "glowDutyPct",
    "pumpPeriodMs",
    "fanRpm",
    "faultCategory",
    "faultCode"
  ];

  const lines = [columns.join(",")];
  for (const sample of samples) {
    lines.push(columns.map((c) => csvEscape(sample?.[c])).join(","));
  }
  return lines.join("\r\n");
}

function csvEscape(value) {
  if (value == null) return "";
  const text = String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, "\"\"")}"`;
  return text;
}

function startConnectedTimer() {
  connectedAtMs = Date.now();
  updateConnectedTimerUi();
  if (connectedUiTimer != null) clearInterval(connectedUiTimer);
  connectedUiTimer = window.setInterval(() => {
    updateConnectedTimerUi();
  }, 1000);
}

function stopConnectedTimer() {
  connectedAtMs = null;
  if (connectedUiTimer != null) {
    clearInterval(connectedUiTimer);
    connectedUiTimer = null;
  }
  els.deviceConnectedFor.textContent = "00:00:00";
}

function updateConnectedTimerUi() {
  if (!ble?.isConnected() || connectedAtMs == null) {
    els.deviceConnectedFor.textContent = "00:00:00";
    return;
  }
  els.deviceConnectedFor.textContent = formatHms(Date.now() - connectedAtMs);
  if (logSession.phase === "running") updateLoggingUi();
}

function formatHms(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function renderFailureCodesList(productType) {
  els.faultList.textContent = "";

  const fc = state.failureCodes;
  if (!fc) {
    els.faultList.appendChild(
      makeFaultEmpty("Press “Read fault codes” to load stored fault history (E1–E6).")
    );
    return;
  }

  const codes = Array.isArray(fc.codesRaw) ? fc.codesRaw : [];
  const withCodes = codes.map((code, idx) => ({ slot: idx + 1, code: Number(code) & 0xff })).filter((e) => e.code !== 0x00);

  if (!withCodes.length) {
    els.faultList.appendChild(makeFaultEmpty("No stored fault codes."));
    return;
  }

  for (const entry of withCodes) {
    const description = lookupFaultDescription({ productType, code: entry.code }) || "Unknown fault code";
    const item = document.createElement("details");
    item.className = "faultItem";

    const summary = document.createElement("summary");
    summary.className = "mono";
    summary.textContent = `E${entry.slot} ${hexByte(entry.code)} — ${String(description).trim()}`;

    const body = document.createElement("div");
    body.className = "muted small";
    body.textContent = "See the service manual for troubleshooting steps.";

    item.appendChild(summary);
    item.appendChild(body);
    els.faultList.appendChild(item);
  }
}

function makeFaultEmpty(text) {
  const node = document.createElement("div");
  node.className = "faultEmpty muted small";
  node.textContent = text;
  return node;
}

function updateUuidUi() {
  const selected = String(els.profile.value);
  els.customUuids.hidden = selected !== "custom";

  const label = getBleSetting().label;
  const display = formatUuidsForUi();
  els.uuids.textContent = `${label}\n${display}`;
}

function getBleSetting() {
  const selected = String(els.profile.value);
  if (selected === "custom") {
    return {
      label: "custom",
      serviceUuid: String(els.customServiceUuid.value || PROFILES.prod.serviceUuid).trim(),
      notifyCharacteristicUuid: String(els.customNotifyUuid.value || PROFILES.prod.notifyCharacteristicUuid).trim(),
      writeCharacteristicUuid: String(els.customWriteUuid.value || PROFILES.prod.writeCharacteristicUuid).trim()
    };
  }
  if (selected === "auto") {
    return {
      label: "auto",
      profiles: PROFILES.auto.profiles
    };
  }
  const profile = PROFILES[selected] ?? PROFILES.prod;
  return {
    label: selected,
    serviceUuid: profile.serviceUuid,
    notifyCharacteristicUuid: profile.notifyCharacteristicUuid,
    writeCharacteristicUuid: profile.writeCharacteristicUuid
  };
}

function clampByte(value) {
  const n = Number.isFinite(value) ? Math.round(value) : 0;
  return Math.max(0, Math.min(255, n));
}

function isControlSetOverride(value) {
  return value === "bison" || value === "walrus";
}

function formatUuidsForUi() {
  const setting = getBleSetting();
  if ("profiles" in setting) {
    return setting.profiles
      .map(
        (p) =>
          `- ${p.label}: service=${p.serviceUuid}\n  notify=${p.notifyCharacteristicUuid}\n  write=${p.writeCharacteristicUuid}`
      )
      .join("\n");
  }
  return `service: ${setting.serviceUuid}\nnotify:  ${setting.notifyCharacteristicUuid}\nwrite:   ${setting.writeCharacteristicUuid}`;
}

function createBleLink(setting) {
  /** @type {any} */
  const opts = {
    onFrame: onFrame,
    onDisconnect: () => disconnect("device"),
    onLog: (msg) => addLog(`[ble] ${msg}`)
  };
  if ("profiles" in setting) {
    Object.assign(opts, { profiles: setting.profiles });
  } else {
    Object.assign(opts, {
      serviceUuid: setting.serviceUuid,
      notifyCharacteristicUuid: setting.notifyCharacteristicUuid,
      writeCharacteristicUuid: setting.writeCharacteristicUuid
    });
  }
  return new BleLink(opts);
}

async function refreshKnownDevices() {
  if (!navigator.bluetooth || typeof navigator.bluetooth.getDevices !== "function") {
    els.refreshKnown.hidden = true;
    els.knownDevices.hidden = true;
    return;
  }

  els.refreshKnown.hidden = false;
  try {
    knownDevices = await navigator.bluetooth.getDevices();
  } catch (e) {
    addLog(`getDevices failed: ${String(e?.message || e)}`);
    knownDevices = [];
  }

  renderKnownDevices();
}

function renderKnownDevices() {
  els.knownList.textContent = "";

  if (!knownDevices.length) {
    els.knownDevices.hidden = true;
    return;
  }

  els.knownDevices.hidden = false;
  for (const device of knownDevices) {
    const item = document.createElement("div");
    item.className = "knownItem";

    const meta = document.createElement("div");
    meta.className = "knownMeta";

    const name = document.createElement("div");
    name.className = "knownName";
    name.textContent = device.name || "(unnamed device)";

    const id = document.createElement("div");
    id.className = "knownId mono muted";
    id.textContent = device.id;

    meta.appendChild(name);
    meta.appendChild(id);

    const btn = document.createElement("button");
    btn.className = "primary";
    btn.textContent = "Connect";
    btn.setAttribute("data-device-id", device.id);

    item.appendChild(meta);
    item.appendChild(btn);

    els.knownList.appendChild(item);
  }
}

function updateCompatibilityBanner() {
  const issues = [];

  const ua = String(navigator.userAgent || "");
  const isIOS = /iPad|iPhone|iPod/.test(ua);
  const isWebKit = /AppleWebKit/.test(ua) && !/Chrome|CriOS|EdgiOS/.test(ua);

  if (!isSecureContext) {
    issues.push("This app requires HTTPS (or localhost) to use Bluetooth.");
  }
  if (isIOS) {
    issues.push("iOS browsers don’t support Web Bluetooth, so direct BLE control won’t work on iPhone/iPad.");
  }
  if (!BleLink.isSupported()) {
    issues.push("Web Bluetooth is not available in this browser.");
  } else if (isWebKit) {
    issues.push("Safari/WebKit doesn’t support Web Bluetooth. Use Chrome/Edge on Android or desktop.");
  }

  if (issues.length) {
    els.compatBanner.hidden = false;
    els.compatBanner.textContent = issues.join(" ");
    els.connect.disabled = true;
    bleAllowed = false;
  } else {
    els.compatBanner.hidden = true;
    els.compatBanner.textContent = "";
    els.connect.disabled = false;
    bleAllowed = true;
  }
}

function setupInstall() {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    // eslint-disable-next-line no-undef
    installPrompt = /** @type {BeforeInstallPromptEvent} */ (e);
    els.install.hidden = false;
  });

  window.addEventListener("appinstalled", () => {
    toast({ title: "Installed", body: "App installed to your home screen.", kind: "info" });
    els.install.hidden = true;
    installPrompt = null;
  });

  els.install.addEventListener("click", async () => {
    if (!installPrompt) return;
    els.install.disabled = true;
    try {
      await installPrompt.prompt();
      await installPrompt.userChoice;
    } finally {
      els.install.disabled = false;
      els.install.hidden = true;
      installPrompt = null;
    }
  });
}

function toast({ title, body, kind = "info", timeoutMs = 4000 }) {
  const node = document.createElement("div");
  node.className = `toast ${kind === "error" ? "error" : ""}`;

  const t = document.createElement("div");
  t.className = "toastTitle";
  t.textContent = title;

  const b = document.createElement("div");
  b.className = "toastBody";
  b.textContent = body;

  node.appendChild(t);
  node.appendChild(b);
  els.toastHost.appendChild(node);

  window.setTimeout(() => {
    node.remove();
  }, timeoutMs);
}

function getProductType(handshake) {
  const pv = handshake?.productVersionHeater;
  if (typeof pv !== "number") return null;
  if (PRODUCT.BISON.has(pv)) return "Bison";
  if (PRODUCT.WALRUS.has(pv)) return "Walrus";
  return "Unknown";
}

function formatWorkingMode(mode) {
  switch (mode & 0xff) {
    case ECU.WORKING_MODES.TEMPERING:
      return "Tempering";
    case ECU.WORKING_MODES.WARM_POWER:
      return "Warm power";
    case ECU.WORKING_MODES.VENTILATION:
      return "Ventilation";
    case ECU.WORKING_MODES.PUMP_OIL:
      return "Pump oil";
    case ECU.WORKING_MODES.SHUTDOWN:
      return "Shutdown";
    default:
      return `0x${(mode & 0xff).toString(16).padStart(2, "0")}`;
  }
}

function formatHostStatus(host) {
  switch (host & 0xff) {
    case 0x00:
      return "Waiting";
    case 0x0f:
      return "Undefined";
    case 0x01:
      return "Self test";
    case 0x02:
      return "Ignition";
    case 0x03:
      return "Stable combustion";
    case 0x05:
      return "Fuel priming";
    case 0x06:
      return "Ventilation";
    case 0x07:
      return "Heater idle";
    case 0x08:
      return "Shutting down";
    case 0x0a:
      return "Shutdown immediate";
    default:
      return `0x${(host & 0xff).toString(16).padStart(2, "0")}`;
  }
}

function formatLevel(productType, raw, readable) {
  if (productType === "Walrus") return `Power ${raw}`;
  if (productType === "Bison") return `${readable} (raw 0x${(raw & 0xff).toString(16).padStart(2, "0")})`;
  return `${raw}`;
}

function hexByte(b) {
  if (typeof b !== "number") return "—";
  return `0x${(b & 0xff).toString(16).padStart(2, "0")}`;
}

function formatVolts(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  const rounded = Math.round(v * 10) / 10;
  const text = rounded % 1 === 0 ? String(rounded.toFixed(0)) : String(rounded.toFixed(1));
  return `${text} V`;
}

function cleanSensorsForDisplay(sensors, battery, derived) {
  const glowDutyPercent = derived?.glowDutyPercent ?? sensors.hotPlugDutyCyclePercent;
  const fanRpm = derived?.fanRpm ?? sensors.fanSpeedRpm;
  return {
    inletTemperatureC: sensors.inletTemperature,
    ambientTemperatureC: sensors.ambientTemperature,
    housingTemperatureC: sensors.housingTemperature,
    batteryVoltage: battery ? formatVolts(battery.volts) : "—",
    batteryVoltageSpec: formatVolts(sensors.voltageVolts),
    batteryVoltageRaw: sensors.voltageRaw,
    batteryVoltageMode: battery ? battery.modeUsed : "—",
    glowDuty: `${glowDutyPercent}%`,
    glowDutyRaw: sensors.hotPlugDutyCycleRaw,
    glowDutyMode: derived?.glowMode ?? "raw100",
    pumpPeriodMs: `${sensors.pumpPeriodMs} ms`,
    pumpOilCycleRaw: sensors.pumpOilCycleRaw,
    fanSpeedRpm: `${fanRpm} rpm`,
    fanSpeedRaw: sensors.fanSpeedRaw,
    fanSpeedMode: derived?.fanMode ?? "x100",
    fault: sensors.hasFailure
      ? `${sensors.faultCategory}: 0x${(sensors.currentFailureRaw & 0xff).toString(16).padStart(2, "0")}`
      : "OK"
  };
}

function deriveEcuSensors(sensors, workingParams) {
  if (!sensors || sensors.type !== "sensors") return null;

  const glow = decodeGlowDutyPercent(sensors.hotPlugDutyCycleRaw);
  const fan = decodeEcuFanRpm(sensors.fanSpeedRaw, workingParams?.fanType);

  return {
    glowDutyPercent: glow.percent,
    glowMode: glow.mode,
    fanRpm: fan.rpm,
    fanMode: fan.mode
  };
}

function decodeGlowDutyPercent(raw, { preferMode = "raw100" } = {}) {
  const v = raw & 0xff;
  const asPercent100 = v;
  const asPercent255 = Math.round((v / 255) * 100);

  const best = chooseByRange(
    [
      { value: asPercent100, mode: "raw100" },
      { value: asPercent255, mode: "raw255" }
    ],
    { min: 0, max: 100, preferMode }
  );

  return { percent: best.value, mode: best.mode };
}

function decodeEcuFanRpm(raw, fanTypeByte, { preferMode = "x100" } = {}) {
  const v = raw & 0xff;
  if (v === 0) return { rpm: 0, mode: "x100" };

  const rpm100 = v * 100;
  const pulseDivisor = pickFanPulseDivisor(fanTypeByte);
  const rpmHz = pulseDivisor > 0 ? Math.round((v * 60) / pulseDivisor) : rpm100;

  const best = chooseByRange(
    [
      { value: rpm100, mode: "x100" },
      { value: rpmHz, mode: "hz" }
    ],
    { min: 0, max: 12000, preferMode }
  );

  return { rpm: best.value, mode: best.mode };
}

function pickFanPulseDivisor(fanTypeByte) {
  const ft = typeof fanTypeByte === "number" ? fanTypeByte & 0xff : 0x00;
  const low = ft & 0x0f;
  const high = (ft >> 4) & 0x0f;

  const isValid = (n) => n === 0x01 || n === 0x02 || n === 0x04;
  if (isValid(low)) return low;
  if (isValid(high)) return high;
  return 0x02;
}

function chooseByRange(candidates, { min, max, preferMode }) {
  const penalty = (n) => {
    if (!Number.isFinite(n)) return Number.POSITIVE_INFINITY;
    if (n < min) return min - n;
    if (n > max) return n - max;
    return 0;
  };

  let best = candidates[0] ?? { value: 0, mode: preferMode };
  let bestPenalty = penalty(best.value);

  for (const cand of candidates) {
    const p = penalty(cand.value);
    if (p < bestPenalty) {
      best = cand;
      bestPenalty = p;
      continue;
    }
    if (p === bestPenalty && cand.mode === preferMode) {
      best = cand;
    }
  }

  return best;
}

function getBatteryReading(voltageRaw) {
  const mode = prefs.batteryVoltageMode === "raw5p1" ? "raw5p1" : "raw5";
  return decodeBatteryVoltage(voltageRaw, { mode });
}

function applyPrefsToUi() {
  els.profile.value = prefs.profile || "auto";
  els.batteryVoltageMode.value = prefs.batteryVoltageMode === "raw5p1" ? "raw5p1" : "raw5";
  els.controlSet.value = isControlSetOverride(prefs.controlSet) ? prefs.controlSet : "auto";
  els.autoPoll.checked = Boolean(prefs.autoPoll);
  els.customServiceUuid.value = prefs.customServiceUuid || "";
  els.customNotifyUuid.value = prefs.customNotifyCharacteristicUuid || "";
  els.customWriteUuid.value = prefs.customWriteCharacteristicUuid || "";

  els.warmAirLevelText.textContent = String(els.warmAirLevel.value);
  els.fanLevelText.textContent = String(els.fanLevel.value);
}

function persistPrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { profile: "auto", batteryVoltageMode: "raw5", controlSet: "auto", autoPoll: false };
    const parsed = JSON.parse(raw);
    const batteryVoltageMode = parsed.batteryVoltageMode === "raw5p1" ? "raw5p1" : "raw5";
    const controlSet = isControlSetOverride(parsed.controlSet) ? parsed.controlSet : "auto";
    return {
      profile: typeof parsed.profile === "string" ? parsed.profile : "auto",
      batteryVoltageMode,
      controlSet,
      autoPoll: Boolean(parsed.autoPoll),
      customServiceUuid: typeof parsed.customServiceUuid === "string" ? parsed.customServiceUuid : "",
      customNotifyCharacteristicUuid:
        typeof parsed.customNotifyCharacteristicUuid === "string" ? parsed.customNotifyCharacteristicUuid : "",
      customWriteCharacteristicUuid:
        typeof parsed.customWriteCharacteristicUuid === "string" ? parsed.customWriteCharacteristicUuid : ""
    };
  } catch {
    return { profile: "auto", batteryVoltageMode: "raw5", controlSet: "auto", autoPoll: false };
  }
}

function byId(id) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el;
}
