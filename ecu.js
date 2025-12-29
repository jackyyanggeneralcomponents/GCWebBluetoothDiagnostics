export const ECU = Object.freeze({
  COMMAND_SIZE: 17,
  DATA_SIZE: 12,
  DATA_START_INDEX: 3,
  CS_START_INDEX: 15,
  SLAVE_ADDRESS: 0x01,

  CIDS: Object.freeze({
    HANDSHAKE: 0x03,
    WORKING_MODE: 0x04,
    WORKING_PARAMS: 0x05,
    SENSOR_READ: 0x06,
    SERIAL_NUMBER: 0x07,
    READ_FAILURE: 0x08,
    CLEAR_FAULT: 0x09,
    CHANGE_NAME: 0x0a,
    CONTROLLER_UPGRADE_MODE: 0x0f
  }),

  WORKING_MODES: Object.freeze({
    TEMPERING: 0x01,
    WARM_POWER: 0x02,
    VENTILATION: 0x03,
    PUMP_OIL: 0x07,
    SHUTDOWN: 0x0a
  })
});

export function buildHandshakeCommand() {
  return buildCommandFrame(ECU.CIDS.HANDSHAKE);
}

export function buildQueryWorkingParamsCommand() {
  return buildCommandFrame(ECU.CIDS.WORKING_PARAMS, new Uint8Array(ECU.DATA_SIZE), { retries: 1 });
}

export function buildReadSensorsDataCommand() {
  return buildCommandFrame(ECU.CIDS.SENSOR_READ, new Uint8Array(ECU.DATA_SIZE), { retries: 1 });
}

export function buildReadFailureCodesCommand() {
  return buildCommandFrame(ECU.CIDS.READ_FAILURE, new Uint8Array(ECU.DATA_SIZE), { retries: 1 });
}

export function buildClearFailureCodesCommand() {
  return buildCommandFrame(ECU.CIDS.CLEAR_FAULT);
}

/**
 * Mirrors Android's SetWorkingParamsCmd (CID 0x04):
 * - mData[0] = workingMode
 * - mData[1] = temperature (used by some modes/products)
 * - mData[2] = warmAirValue OR powerLevel (walrus)
 *
 * @param {object} args
 * @param {number} args.workingMode byte 0-255
 * @param {number} [args.temperature] byte 0-255
 * @param {number} [args.level] byte 0-255 (warmAirValue or powerLevel)
 */
export function buildSetWorkingParamsCommand({ workingMode, temperature = 0x00, level = 0x00 }) {
  const data = new Uint8Array(ECU.DATA_SIZE);
  data[0] = workingMode & 0xff;
  data[1] = temperature & 0xff;
  data[2] = level & 0xff;
  return buildCommandFrame(ECU.CIDS.WORKING_MODE, data, { retries: 8 });
}

/**
 * Encodes Android's mapping (1..7 -> 0x05,0x0A,0x0F,0x14,0x19,0x1E,0x23).
 * @param {number} level 1..7
 */
export function encodeLevel1to7(level) {
  switch (Number(level)) {
    case 1:
      return 0x05;
    case 2:
      return 0x0a;
    case 3:
      return 0x0f;
    case 4:
      return 0x14;
    case 5:
      return 0x19;
    case 6:
      return 0x1e;
    case 7:
      return 0x23;
    default:
      return 0x05;
  }
}

/**
 * Mirrors WorkingParams.getReadableWarmAirValue() ranges.
 * @param {number} raw byte 0-255
 */
export function decodeLevelTo1to7(raw) {
  const value = raw & 0xff;
  if (value >= 1 && value <= 5) return 1;
  if (value >= 6 && value <= 10) return 2;
  if (value >= 11 && value <= 15) return 3;
  if (value >= 16 && value <= 20) return 4;
  if (value >= 21 && value <= 25) return 5;
  if (value >= 26 && value <= 30) return 6;
  if (value >= 31 && value <= 35) return 7;
  return 1;
}

/**
 * Protocol (CID 0x06): temperature bytes are encoded as `actual + 50`.
 * This allows representing negative temperatures down to -50°C.
 * @param {number} raw byte 0-255
 */
export function decodeTemperatureByte(raw) {
  return (raw & 0xff) - 50;
}

/**
 * Interprets a byte that likely represents a percent (0..100). Values outside are clamped.
 * @param {number} raw byte 0-255
 */
export function decodePercentByte(raw) {
  const value = raw & 0xff;
  return Math.max(0, Math.min(100, value));
}

/**
 * Decodes the battery voltage from a single byte.
 *
 * Protocol (CID 0x06): voltage is encoded as `actual * 5` (0.2V per step), so `volts = raw / 5`.
 *
 * Some installations appear to show an extra +0.2V on their physical display; `raw5p1` keeps the
 * previous debug override available (volts = (raw+1)/5).
 *
 * @param {number} raw byte 0-255
 * @param {{mode?: "raw5" | "raw5p1" | "raw10" | "raw8" | "auto"}} [opts]
 * @returns {{volts: number, modeUsed: "raw5" | "raw5p1" | "raw10" | "raw8"}}
 */
export function decodeBatteryVoltage(raw, opts = {}) {
  const v = raw & 0xff;
  const requestedMode = opts.mode ?? "raw5";

  switch (requestedMode) {
    case "raw5p1":
      return { volts: (v + 1) / 5, modeUsed: "raw5p1" };
    case "raw10":
      return { volts: v / 10, modeUsed: "raw10" };
    case "raw8":
      return { volts: v / 8, modeUsed: "raw8" };
    case "auto":
    case "raw5":
    default:
      return { volts: v / 5, modeUsed: "raw5" };
  }
}

/**
 * Interprets fan speed byte as RPM.
 *
 * The ECU sends fan speed as a single byte; in practice this is a scaled value.
 * A common convention is "hundreds of RPM".
 *
 * @param {number} raw byte 0-255
 */
export function decodeFanRpm(raw) {
  return (raw & 0xff) * 100;
}

/**
 * Interprets pump cycle as a period in milliseconds.
 *
 * Many heater ECUs report pump cycle in 10ms steps (0..2550ms).
 *
 * @param {number} raw byte 0-255
 */
export function decodePumpPeriodMs(raw) {
  return (raw & 0xff) * 10;
}
/**
 * @param {string} name up to 12 bytes (UTF-8); longer strings are truncated.
 */
export function buildRenameDeviceCommand(name) {
  const encoder = new TextEncoder();
  const nameBytes = encoder.encode(String(name));
  const data = new Uint8Array(ECU.DATA_SIZE);
  data.set(nameBytes.slice(0, ECU.DATA_SIZE), 0);
  return buildCommandFrame(ECU.CIDS.CHANGE_NAME, data);
}

export function buildQuerySerialNumberCommand() {
  return buildCommandFrame(ECU.CIDS.SERIAL_NUMBER, new Uint8Array(ECU.DATA_SIZE), { retries: 1 });
}

export function buildControllerUpgradeModeCommand(dataByte) {
  const data = new Uint8Array(ECU.DATA_SIZE);
  data[0] = dataByte & 0xff;
  return buildCommandFrame(ECU.CIDS.CONTROLLER_UPGRADE_MODE, data);
}

export function buildFirmwareFlashEndCommand() {
  return new Uint8Array([0xfe, 0xfa, 0xfc, 0xaa, 0xb1]);
}

/**
 * @param {number} cid byte 0-255
 * @param {Uint8Array} [data] 12 bytes
 * @param {object} [meta]
 * @param {number} [meta.retries]
 */
export function buildCommandFrame(cid, data = new Uint8Array(ECU.DATA_SIZE), meta = {}) {
  if (!(data instanceof Uint8Array)) throw new Error("data must be Uint8Array");
  if (data.length !== ECU.DATA_SIZE) throw new Error(`data must be ${ECU.DATA_SIZE} bytes`);

  const frame = new Uint8Array(ECU.COMMAND_SIZE);
  frame[0] = ECU.SLAVE_ADDRESS;
  frame[1] = cid & 0xff;
  frame[2] = ECU.DATA_SIZE;
  frame.set(data, ECU.DATA_START_INDEX);

  const crc = modbusCrc(frame.slice(0, ECU.COMMAND_SIZE - 2));
  frame[ECU.CS_START_INDEX] = crc[0];
  frame[ECU.CS_START_INDEX + 1] = crc[1];

  return Object.assign(frame, { meta });
}

/**
 * @param {Uint8Array} frame 17-byte frame
 * @returns {null|object}
 */
export function parseFrame(frame) {
  if (!(frame instanceof Uint8Array)) return null;
  if (frame.length !== ECU.COMMAND_SIZE) return null;
  if (frame[0] !== ECU.SLAVE_ADDRESS) return null;
  if (frame[2] !== ECU.DATA_SIZE) return null;

  const cid = frame[1] & 0xff;
  const data = frame.slice(ECU.DATA_START_INDEX, ECU.CS_START_INDEX);

  const expectedCrc = modbusCrc(frame.slice(0, ECU.COMMAND_SIZE - 2));
  const crcLow = frame[ECU.CS_START_INDEX] & 0xff;
  const crcHigh = frame[ECU.CS_START_INDEX + 1] & 0xff;
  const crcOk = expectedCrc[0] === crcLow && expectedCrc[1] === crcHigh;

  switch (cid) {
    case ECU.CIDS.HANDSHAKE:
      return {
        type: "handshake",
        cid,
        crcOk,
        productVersionHeater: data[0] & 0xff,
        softwareVersionHeater: data[1] & 0xff,
        productVersionController: data[4] & 0xff,
        softwareVersionController: data[5] & 0xff,
        lcdProgram: data[6] & 0xff
      };

    case ECU.CIDS.WORKING_PARAMS: {
      const workingHoursLow = data[6] & 0xff;
      const workingHoursHigh = data[7] & 0xff;
      const ignitionsLow = data[9] & 0xff;
      const ignitionsHigh = data[10] & 0xff;
      return {
        type: "workingParams",
        cid,
        crcOk,
        workingMode: data[0] & 0xff,
        temperature: data[1] & 0xff,
        levelRaw: data[2] & 0xff, // warmAirValue OR powerLevel (walrus)
        levelReadable: decodeLevelTo1to7(data[2]),
        barometricPressure: data[3] & 0xff,
        fanType: data[5] & 0xff,
        workingHours: (workingHoursHigh << 8) | workingHoursLow,
        workingMinutes: data[8] & 0xff,
        ignitions: (ignitionsHigh << 8) | ignitionsLow,
        hostStatus: data[11] & 0xff
      };
    }

    case ECU.CIDS.READ_FAILURE: {
      const codesRaw = Array.from(data.slice(0, 6), (b) => b & 0xff);
      return {
        type: "failureCodes",
        cid,
        crcOk,
        codesRaw,
        hasAny: codesRaw.some((c) => c !== 0x00)
      };
    }

    case ECU.CIDS.CLEAR_FAULT:
      return {
        type: "clearFault",
        cid,
        crcOk
      };

    case ECU.CIDS.SENSOR_READ:
      return {
        type: "sensors",
        cid,
        crcOk,
        voltageRaw: data[0] & 0xff,
        voltageVolts: (data[0] & 0xff) / 5,
        inletTemperatureRaw: data[1] & 0xff,
        inletTemperature: decodeTemperatureByte(data[1]),
        hotPlugDutyCycleRaw: data[2] & 0xff,
        hotPlugDutyCyclePercent: decodePercentByte(data[2]),
        housingTemperatureRaw: data[3] & 0xff,
        housingTemperature: decodeTemperatureByte(data[3]),
        fanSpeedRaw: data[4] & 0xff,
        fanSpeedRpm: decodeFanRpm(data[4]),
        pumpOilCycleRaw: data[5] & 0xff,
        pumpPeriodMs: decodePumpPeriodMs(data[5]),
        ambientTemperatureRaw: data[6] & 0xff,
        ambientTemperature: decodeTemperatureByte(data[6]),
        currentFailureRaw: data[10] & 0xff,
        faultCategoryRaw: data[11] & 0xff,
        faultCategory: (data[11] & 0xff) === 0x00 ? "Alarm" : (data[11] & 0xff) === 0x01 ? "Fault" : "Unknown",
        hasFailure: (data[10] & 0xff) !== 0x00
      };

    case ECU.CIDS.SERIAL_NUMBER:
      return {
        type: "serialNumber",
        cid,
        crcOk,
        serialNumber: decodeSerialNumber(data)
      };

    case ECU.CIDS.CONTROLLER_UPGRADE_MODE:
      return {
        type: "controllerUpgradeMode",
        cid,
        crcOk,
        dataByte: data[0] & 0xff
      };

    default:
      return {
        type: "unknown",
        cid,
        crcOk,
        data
      };
  }
}

/**
 * @param {Uint8Array} data 12 bytes
 */
function decodeSerialNumber(data) {
  // Port of QuerySerialNumberCmd.parse():
  // - For i=0..7: format each byte as "%02d" (minimum width 2, decimal)
  // - Take digits [5..6] as ASCII code -> char
  // - Replace range [5,7) with that char
  const parts = [];
  for (let i = 0; i <= 7; i++) {
    const v = data[i] & 0xff;
    parts.push(String(v).padStart(2, "0"));
  }
  const serialDec = parts.join("");
  if (serialDec.length < 7) return serialDec;

  const code = Number(`${serialDec[5]}${serialDec[6]}`);
  const fuelType = String.fromCharCode(Number.isFinite(code) ? code : 0);
  return serialDec.slice(0, 5) + fuelType + serialDec.slice(7);
}

/**
 * @param {Uint8Array} bytes
 */
export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => (b & 0xff).toString(16).padStart(2, "0")).join(" ");
}

/**
 * Standard Modbus CRC16 (poly 0xA001), returns [low, high].
 * Mirrors BaseCommand.calculateModbusCRC() output order.
 *
 * @param {Uint8Array} data
 * @returns {Uint8Array}
 */
export function modbusCrc(data) {
  let crc = 0xffff;
  for (const b of data) {
    crc ^= b & 0xff;
    for (let i = 0; i < 8; i++) {
      if (crc & 0x0001) {
        crc = (crc >>> 1) ^ 0xa001;
      } else {
        crc = crc >>> 1;
      }
    }
  }
  const low = crc & 0xff;
  const high = (crc >>> 8) & 0xff;
  return new Uint8Array([low, high]);
}
