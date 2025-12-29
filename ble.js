export class BleLink {
  /**
   * @param {object} opts
   * @param {string} [opts.serviceUuid]
   * @param {string} [opts.notifyCharacteristicUuid]
   * @param {string} [opts.writeCharacteristicUuid]
   * @param {{label?: string, serviceUuid: string, notifyCharacteristicUuid: string, writeCharacteristicUuid: string}[]} [opts.profiles]
   * @param {(frame: Uint8Array) => void} [opts.onFrame]
   * @param {(reason?: string) => void} [opts.onDisconnect]
   * @param {(msg: string) => void} [opts.onLog]
   */
  constructor({
    serviceUuid,
    notifyCharacteristicUuid,
    writeCharacteristicUuid,
    profiles,
    onFrame,
    onDisconnect,
    onLog
  }) {
    /** @type {{label?: string, serviceUuid: string, notifyCharacteristicUuid: string, writeCharacteristicUuid: string}[]} */
    this.profiles = (profiles?.length
      ? profiles
      : [
          {
            serviceUuid,
            notifyCharacteristicUuid,
            writeCharacteristicUuid
          }
        ]
    ).map((p) => ({
      label: p.label,
      serviceUuid: normalizeUuidRequired(p.serviceUuid, "serviceUuid"),
      notifyCharacteristicUuid: normalizeUuidRequired(p.notifyCharacteristicUuid, "notifyCharacteristicUuid"),
      writeCharacteristicUuid: normalizeUuidRequired(p.writeCharacteristicUuid, "writeCharacteristicUuid")
    }));

    if (!this.profiles.length) {
      throw new Error("BleLink requires at least one BLE profile (service/notify/write UUIDs).");
    }

    this.onFrame = onFrame ?? (() => {});
    this.onDisconnect = onDisconnect ?? (() => {});
    this.onLog = onLog ?? (() => {});

    /** @type {{label?: string, serviceUuid: string, notifyCharacteristicUuid: string, writeCharacteristicUuid: string}|null} */
    this.activeProfile = null;

    /** @type {BluetoothDevice|null} */
    this.device = null;
    /** @type {BluetoothRemoteGATTServer|null} */
    this.server = null;
    /** @type {BluetoothRemoteGATTService|null} */
    this.service = null;
    /** @type {BluetoothRemoteGATTCharacteristic|null} */
    this.notifyCharacteristic = null;
    /** @type {BluetoothRemoteGATTCharacteristic|null} */
    this.writeCharacteristic = null;

    /** @type {Uint8Array} */
    this.rxBuffer = new Uint8Array(0);

    this._onGattDisconnected = () => {
      this.onLog("GATT disconnected");
      this._reset();
      this.onDisconnect("disconnected");
    };
  }

  static isSupported() {
    return typeof navigator !== "undefined" && "bluetooth" in navigator;
  }

  isConnected() {
    return Boolean(this.device?.gatt?.connected && this.notifyCharacteristic && this.writeCharacteristic);
  }

  getActiveProfile() {
    return this.activeProfile;
  }

  async requestAndConnect() {
    if (!BleLink.isSupported()) {
      throw new Error("Web Bluetooth is not available in this browser.");
    }

    const services = unique(this.profiles.map((p) => p.serviceUuid));
    const filters = services.map((uuid) => ({ services: [uuid] }));

    const requestOptions = {
      filters,
      optionalServices: services
    };

    this.onLog("Requesting BLE device…");
    // eslint-disable-next-line no-undef
    const device = await navigator.bluetooth.requestDevice(requestOptions);
    await this.connectToDevice(device);
  }

  /**
   * @param {BluetoothDevice} device
   */
  async connectToDevice(device) {
    this.device = device;
    this.device.addEventListener("gattserverdisconnected", this._onGattDisconnected);

    if (!this.device.gatt) throw new Error("Selected device has no GATT server.");

    this.onLog(`Connecting to ${device.name || "(unnamed)"}…`);
    this.server = await this.device.gatt.connect();
    this.activeProfile = null;

    let lastError = null;
    for (const profile of this.profiles) {
      try {
        this.onLog(`Trying profile: ${profile.label || profile.serviceUuid}`);
        const service = await this.server.getPrimaryService(profile.serviceUuid);
        const notifyCharacteristic = await service.getCharacteristic(profile.notifyCharacteristicUuid);
        const writeCharacteristic = await service.getCharacteristic(profile.writeCharacteristicUuid);

        this.service = service;
        this.notifyCharacteristic = notifyCharacteristic;
        this.writeCharacteristic = writeCharacteristic;
        this.activeProfile = profile;
        break;
      } catch (e) {
        lastError = e;
      }
    }

    if (!this.notifyCharacteristic || !this.writeCharacteristic || !this.activeProfile) {
      try {
        this.device.gatt.disconnect();
      } catch {
        // ignore
      }
      throw new Error(
        `Could not find required service/characteristics on the selected device. ${lastError ? String(lastError) : ""}`.trim()
      );
    }

    this.notifyCharacteristic.addEventListener("characteristicvaluechanged", (event) => {
      // eslint-disable-next-line no-undef
      const characteristic = /** @type {BluetoothRemoteGATTCharacteristic} */ (event.target);
      if (!characteristic.value) return;

      const value = characteristic.value;
      const chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      this._handleIncoming(chunk);
    });

    await this.notifyCharacteristic.startNotifications();
    this.onLog(`Notifications started (${this.activeProfile.label || this.activeProfile.serviceUuid})`);
  }

  disconnect() {
    try {
      if (this.device?.gatt?.connected) {
        this.onLog("Disconnecting…");
        this.device.gatt.disconnect();
      }
    } finally {
      this._reset();
    }
  }

  /**
   * @param {Uint8Array} bytes
   */
  async write(bytes) {
    if (!this.writeCharacteristic) throw new Error("Not connected.");
    if (!(bytes instanceof Uint8Array)) {
      throw new Error("write(bytes) expects a Uint8Array.");
    }

    // Prefer writeWithoutResponse when available (matches typical BLE UART-style usage),
    // but fall back to writeValue for broad compatibility.
    const c = this.writeCharacteristic;
    if (c.writeValueWithoutResponse && c.properties.writeWithoutResponse) {
      await c.writeValueWithoutResponse(bytes);
    } else {
      await c.writeValue(bytes);
    }
  }

  /**
   * @param {Uint8Array} chunk
   */
  _handleIncoming(chunk) {
    if (chunk.length === 0) return;

    this.rxBuffer = concatUint8(this.rxBuffer, chunk);
    this._drainEcuFrames();
  }

  _drainEcuFrames() {
    // ECU frames are 17 bytes and start with 0x01. Be resilient to misalignment.
    while (this.rxBuffer.length > 0) {
      const start = this.rxBuffer.indexOf(0x01);
      if (start === -1) {
        this.rxBuffer = new Uint8Array(0);
        return;
      }
      if (this.rxBuffer.length - start < 17) {
        this.rxBuffer = this.rxBuffer.slice(start);
        return;
      }

      const frame = this.rxBuffer.slice(start, start + 17);
      this.onFrame(frame);
      this.rxBuffer = this.rxBuffer.slice(start + 17);
    }
  }

  _reset() {
    try {
      this.device?.removeEventListener("gattserverdisconnected", this._onGattDisconnected);
    } catch {
      // ignore
    }
    this.activeProfile = null;
    this.server = null;
    this.service = null;
    this.notifyCharacteristic = null;
    this.writeCharacteristic = null;
    this.rxBuffer = new Uint8Array(0);
  }
}

/**
 * @param {string} uuid
 */
function normalizeUuid(uuid) {
  return String(uuid).trim().toLowerCase();
}

/**
 * @param {string} uuid
 * @param {string} label
 */
function normalizeUuidRequired(uuid, label) {
  const value = String(uuid ?? "").trim().toLowerCase();
  if (!value) {
    throw new Error(`${label} is required`);
  }
  return value;
}

/**
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 */
function concatUint8(a, b) {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * @param {string[]} items
 */
function unique(items) {
  return Array.from(new Set(items));
}
