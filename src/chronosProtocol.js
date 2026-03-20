/**
 * chronosProtocol.js
 * 
 * Implements the Chronos ESP32 BLE binary protocol.
 * Reverse-engineered from: https://github.com/fbiego/chronos-esp32
 * 
 * The ESP32 runs a BLE server using the Nordic UART Service (NUS).
 * Our app acts as the BLE client, writing commands to the RX characteristic.
 * 
 * Packet format: [0xAB, lenH, lenL, 0xFE, cmdByte, subByte, ...payload]
 *   - Bytes 1-2: big-endian length of (total_packet_size - 3)
 *   - Byte 3: 0xFE (phone → ESP32) or 0xFF (ESP32 → phone)
 *   - Byte 4: command identifier
 *   - Byte 5: sub-command
 *   - Remaining: command-specific payload
 */

import { Buffer } from 'buffer';

// ─── BLE UUIDs (Nordic UART Service) ───────────────────────────────────────────
export const SERVICE_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const CHAR_UUID_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'; // Phone writes here
export const CHAR_UUID_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // ESP32 notifies here

// ─── Command Constants ─────────────────────────────────────────────────────────
const CMD_NAVIGATION = 0xEF;
const CMD_TIME = 0x93;
const CMD_NOTIFICATION = 0x72;

const DIRECTION_FE = 0xFE; // Phone → ESP32
const DIRECTION_FF = 0xFF; // ESP32 → Phone

// ─── Navigation Sub-commands ───────────────────────────────────────────────────
const NAV_STOP = 0x00;
const NAV_DISABLED = 0xFF;
const NAV_DATA = 0x80;

/**
 * Build the packet header with correct length encoding.
 * @param {number} cmdByte - Command byte (e.g., 0xEF for navigation)
 * @param {number} subByte - Sub-command byte
 * @param {Buffer} payload - Payload data after the header
 * @returns {Buffer} Complete packet
 */
function buildPacket(cmdByte, subByte, payload) {
  // Total packet: [0xAB, lenH, lenL, 0xFE, cmdByte, subByte, ...payload]
  // len = (total - 3) = (6 + payload.length - 3) = (3 + payload.length)
  const len = 3 + payload.length;
  const header = Buffer.from([
    0xAB,
    (len >> 8) & 0xFF,  // lenH
    len & 0xFF,          // lenL
    DIRECTION_FE,
    cmdByte,
    subByte,
  ]);
  return Buffer.concat([header, payload]);
}

/**
 * Encode a string as a null-terminated UTF-8 buffer.
 * @param {string} str - The string to encode
 * @returns {Buffer} Null-terminated buffer
 */
function nullTerminated(str) {
  const encoded = Buffer.from(str || '', 'utf-8');
  return Buffer.concat([encoded, Buffer.from([0x00])]);
}

/**
 * Build an "active navigation" packet (command 0xEF, sub 0x80).
 * 
 * The ESP32 parses this as:
 *   byte[6] = hasIcon (0 or 1)
 *   byte[7] = isNavigation (0 or 1)
 *   byte[8..11] = iconCRC (4 bytes, big-endian)
 *   byte[12..] = null-terminated strings: title, duration, distance, eta, directions, speed
 * 
 * @param {Object} nav - Navigation data
 * @param {string} nav.title - Distance to next turn point (e.g., "200 m")
 * @param {string} nav.duration - Time remaining (e.g., "15 min")
 * @param {string} nav.distance - Total distance remaining (e.g., "8.2 km")
 * @param {string} nav.eta - Estimated time of arrival (e.g., "10:35")
 * @param {string} nav.directions - Current street or instruction (e.g., "Church Street")
 * @param {string} nav.speed - Current speed (e.g., "45 km/h"), optional
 * @param {number|null} iconId - ID mapping to the current icon sent to the display
 * @returns {Buffer} Complete navigation packet
 */
export function buildNavigationPacket({
  title = '',
  duration = '',
  distance = '',
  eta = '',
  directions = '',
  speed = '',
} = {}, iconId = null) {
  // Fixed header bytes: hasIcon=0/1, isNavigation=1, iconCRC
  const hasIcon = iconId !== null ? 0x01 : 0x00;
  const crcList = iconId !== null ? 
    [(iconId >> 24) & 0xFF, (iconId >> 16) & 0xFF, (iconId >> 8) & 0xFF, iconId & 0xFF] :
    [0x00, 0x00, 0x00, 0x00];

  const fixedHeader = Buffer.from([
    hasIcon,                      // hasIcon: true/false
    0x01,                         // isNavigation: true
    ...crcList,                   // iconCRC
  ]);

  // Null-terminated string fields in order: title, duration, distance, eta, directions, speed
  const strings = Buffer.concat([
    nullTerminated(title),
    nullTerminated(duration),
    nullTerminated(distance),
    nullTerminated(eta),
    nullTerminated(directions),
    nullTerminated(speed),
  ]);

  const payload = Buffer.concat([fixedHeader, strings]);
  return buildPacket(CMD_NAVIGATION, NAV_DATA, payload);
}

/**
 * Build icon data packets (command 0xEE).
 * Sending a 48x48 1bpp icon (288 bytes) requires three 0xEE packets containing 96 bytes each.
 * @param {number} iconId - ID of the icon to be used as CRC
 * @param {Uint8Array} iconData - 288-byte buffer containing the raw bitmap
 * @returns {Buffer[]} Array of 3 complete 0xEE packets
 */
export function buildNavigationIconPackets(iconId, iconData) {
  const CMD_NAV_ICON = 0xEE;
  const packets = [];
  
  for (let pos = 0; pos < 3; pos++) {
    const crcList = [(iconId >> 24) & 0xFF, (iconId >> 16) & 0xFF, (iconId >> 8) & 0xFF, iconId & 0xFF];
    const payload = Buffer.concat([
      Buffer.from([
        pos,          // byte[6]
        ...crcList,   // byte[7..10]
      ]),
      Buffer.from(iconData.subarray(pos * 96, (pos + 1) * 96)) // byte[11..106]
    ]);
    packets.push(buildPacket(CMD_NAV_ICON, 0x80, payload));
  }
  
  return packets;
}

/**
 * Build a "stop navigation" packet (command 0xEF, sub 0x00).
 * @returns {Buffer} Stop navigation packet
 */
export function buildStopNavigationPacket() {
  return buildPacket(CMD_NAVIGATION, NAV_STOP, Buffer.alloc(0));
}

/**
 * Build a time sync packet (command 0x93).
 * Format: [0xAB, 0x00, 0x0B, 0xFF, 0x93, 0x80, 0x00, yearH, yearL, month, day, hour, minute, second]
 * 
 * @param {Date} [date] - Date to sync, defaults to now
 * @returns {Buffer} Time sync packet
 */
export function buildTimePacket(date = new Date()) {
  const year = date.getFullYear();
  const payload = Buffer.from([
    0x00,                    // padding
    (year >> 8) & 0xFF,      // yearH
    year & 0xFF,             // yearL
    date.getMonth() + 1,     // month (1-indexed)
    date.getDate(),          // day
    date.getHours(),         // hour
    date.getMinutes(),       // minute
    date.getSeconds(),       // second
  ]);

  // Time sync uses 0xFF direction and 0x80 sub-command
  const len = 3 + payload.length;
  const header = Buffer.from([
    0xAB,
    (len >> 8) & 0xFF,
    len & 0xFF,
    DIRECTION_FF,
    CMD_TIME,
    0x80,
  ]);
  return Buffer.concat([header, payload]);
}

/**
 * Build a notification packet (command 0x72).
 * Format: [0xAB, lenH, lenL, 0xFF, 0x72, icon, state, ...message]
 * 
 * @param {string} message - Notification message
 * @param {number} icon - Icon identifier (0x03=Message, 0x0A=WhatsApp, 0xC0=Chronos, etc.)
 * @param {number} state - State (0x02 = new notification)
 * @returns {Buffer} Notification packet
 */
export function buildNotificationPacket(message, icon = 0x03, state = 0x02) {
  const msgBuf = Buffer.from(message || '', 'utf-8');
  const payload = Buffer.concat([
    Buffer.from([icon, state]),
    msgBuf,
  ]);
  
  const len = 3 + payload.length;
  return Buffer.concat([
    Buffer.from([
      0xAB,
      (len >> 8) & 0xFF,
      len & 0xFF,
      DIRECTION_FF,
      CMD_NOTIFICATION,
    ]),
    payload,
  ]);
}

/**
 * Split a packet into BLE-writable chunks.
 * 
 * The Chronos protocol uses this chunking scheme:
 *   - First chunk: raw bytes [0..19] (up to 20 bytes)
 *   - Subsequent chunks: [sequenceNumber, ...up to 19 bytes]
 * 
 * If the packet is ≤ 20 bytes, it's sent as a single write.
 * 
 * @param {Buffer} packet - The full packet to chunk
 * @returns {Buffer[]} Array of chunks ready to write to BLE
 */
export function chunkPacket(packet) {
  if (packet.length <= 20) {
    return [packet];
  }

  const chunks = [];

  // First chunk: raw first 20 bytes
  chunks.push(packet.slice(0, 20));

  // Remaining chunks: [seqNum, ...19 bytes]
  let offset = 20;
  let seq = 0;
  while (offset < packet.length) {
    const payloadSize = Math.min(19, packet.length - offset);
    const chunk = Buffer.alloc(1 + payloadSize);
    chunk[0] = seq++;
    packet.copy(chunk, 1, offset, offset + payloadSize);
    chunks.push(chunk);
    offset += payloadSize;
  }

  return chunks;
}
