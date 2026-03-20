/**
 * bleManager.js
 * 
 * BLE connection manager for communicating with the ESP32 running ChronosESP32.
 * Uses react-native-ble-plx to act as BLE Central (client) connecting to the
 * ESP32's BLE Peripheral (server) using the Nordic UART Service.
 * 
 * Connection flow:
 *   1. Scan for devices advertising the NUS service UUID
 *   2. Connect to the ESP32 device (named "ESP32-Nav")
 *   3. Discover services and characteristics
 *   4. Subscribe to TX characteristic (ESP32 → phone notifications)
 *   5. Write data to RX characteristic (phone → ESP32 commands)
 * 
 * Multi-write chunking:
 *   The Chronos protocol splits packets > 20 bytes:
 *   - First write: raw 20 bytes
 *   - Subsequent writes: [seqNum(1 byte), payload(up to 19 bytes)]
 *   Each write waits ~200ms (matching the ESP32's vTaskDelay).
 */

import { BleManager as PlxBleManager } from 'react-native-ble-plx';
import { Buffer } from 'buffer';
import {
  SERVICE_UUID,
  CHAR_UUID_RX,
  CHAR_UUID_TX,
  buildNavigationPacket,
  buildNavigationIconPackets,
  buildStopNavigationPacket,
  buildTimePacket,
  chunkPacket,
} from './chronosProtocol';
import { ICONS } from './icons';

// ─── Constants ─────────────────────────────────────────────────────────────────
const ESP32_DEVICE_NAME = 'ESP32-Nav';
const SCAN_TIMEOUT_MS = 15000;
const RECONNECT_DELAY_MS = 5000;
const CHUNK_DELAY_MS = 200; // Match ESP32's vTaskDelay(200)

// ─── BLE Manager Singleton ─────────────────────────────────────────────────────
let bleManager = null;

/** @type {import('react-native-ble-plx').Device | null} */
let connectedDevice = null;

/** @type {string | null} */
let rxCharId = null;
let txCharId = null;

let isScanning = false;
let reconnectTimer = null;
let lastSentIconId = null;

// Callbacks
let onConnectionChange = null;
let onDataReceived = null;
let onScanResult = null;
let onError = null;

/**
 * Initialize the BLE manager.
 * @param {Object} callbacks
 * @param {function(boolean, string?)} callbacks.onConnectionChange - Called on connect/disconnect
 * @param {function(Uint8Array)} callbacks.onDataReceived - Called when ESP32 sends data
 * @param {function(string)} callbacks.onScanResult - Called when a device is found during scan
 * @param {function(string)} callbacks.onError - Called on error
 */
export function initBLE(callbacks = {}) {
  onConnectionChange = callbacks.onConnectionChange || (() => {});
  onDataReceived = callbacks.onDataReceived || (() => {});
  onScanResult = callbacks.onScanResult || (() => {});
  onError = callbacks.onError || (() => {});

  if (!bleManager) {
    bleManager = new PlxBleManager();
  }

  // Monitor BLE state
  bleManager.onStateChange((state) => {
    console.log('[BLE] State changed:', state);
    if (state === 'PoweredOn') {
      console.log('[BLE] Bluetooth is powered on and ready');
    }
  }, true);

  return bleManager;
}

/**
 * Scan for ESP32 devices advertising the Nordic UART Service.
 * @param {number} [timeoutMs=15000] - Scan timeout in milliseconds
 * @returns {Promise<import('react-native-ble-plx').Device | null>} Found device or null
 */
export function scanForDevice(timeoutMs = SCAN_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!bleManager) {
      reject(new Error('BLE manager not initialized. Call initBLE() first.'));
      return;
    }
    if (isScanning) {
      console.log('[BLE] Already scanning, ignoring duplicate scan request');
      return;
    }

    isScanning = true;
    let found = false;

    const timeoutHandle = setTimeout(() => {
      if (!found) {
        bleManager.stopDeviceScan();
        isScanning = false;
        console.log('[BLE] Scan timeout - device not found');
        resolve(null);
      }
    }, timeoutMs);

    console.log('[BLE] Starting scan for', ESP32_DEVICE_NAME);

    bleManager.startDeviceScan(
      null, // Fix Android 12+ caching dropping UUIDs from advertisements
      { allowDuplicates: false },
      (error, device) => {
        if (error) {
          clearTimeout(timeoutHandle);
          isScanning = false;
          console.error('[BLE] Scan error:', error.message);
          onError(`Scan error: ${error.message}`);
          reject(error);
          return;
        }

        if (device) {
          const name = device.name || device.localName || '';
          console.log('[BLE] Found device:', name, device.id);
          onScanResult(name);

          if (name === ESP32_DEVICE_NAME) {
            found = true;
            clearTimeout(timeoutHandle);
            bleManager.stopDeviceScan();
            isScanning = false;
            console.log('[BLE] Found target device:', name);
            resolve(device);
          }
        }
      }
    );
  });
}

/**
 * Connect to a BLE device, discover services, and set up notifications.
 * @param {import('react-native-ble-plx').Device} device - Device to connect to  
 * @returns {Promise<boolean>} True if connection successful
 */
export async function connectToDevice(device) {
  try {
    console.log('[BLE] Connecting to', device.name || device.id);

    // Connect
    connectedDevice = await device.connect({
      requestMTU: 512,
      timeout: 10000,
    });

    // Discover services and characteristics
    await connectedDevice.discoverAllServicesAndCharacteristics();
    console.log('[BLE] Services discovered');

    // Get the service
    const services = await connectedDevice.services();
    const nusService = services.find(
      (s) => s.uuid.toLowerCase() === SERVICE_UUID.toLowerCase()
    );

    if (!nusService) {
      throw new Error('Nordic UART Service not found on device');
    }

    // Get characteristics
    const chars = await nusService.characteristics();
    const rxChar = chars.find(
      (c) => c.uuid.toLowerCase() === CHAR_UUID_RX.toLowerCase()
    );
    const txChar = chars.find(
      (c) => c.uuid.toLowerCase() === CHAR_UUID_TX.toLowerCase()
    );

    if (!rxChar) throw new Error('RX characteristic not found');
    if (!txChar) throw new Error('TX characteristic not found');

    rxCharId = rxChar.uuid;
    txCharId = txChar.uuid;

    // Subscribe to TX notifications (ESP32 → phone)
    connectedDevice.monitorCharacteristicForService(
      SERVICE_UUID,
      CHAR_UUID_TX,
      (error, characteristic) => {
        if (error) {
          console.error('[BLE] TX notification error:', error.message);
          return;
        }
        if (characteristic && characteristic.value) {
          const data = Buffer.from(characteristic.value, 'base64');
          console.log('[BLE] Received from ESP32:', data.toString('hex'));
          onDataReceived(data);
        }
      }
    );

    // Monitor disconnection
    connectedDevice.onDisconnected((error, disconnectedDevice) => {
      console.log('[BLE] Device disconnected');
      connectedDevice = null;
      rxCharId = null;
      txCharId = null;
      onConnectionChange(false, 'Disconnected');

      // Auto-reconnect
      scheduleReconnect();
    });

    console.log('[BLE] Connected and ready!');
    onConnectionChange(true, device.name || device.id);

    // Sync time after connection
    await syncTime();

    return true;
  } catch (error) {
    console.error('[BLE] Connection failed:', error.message);
    connectedDevice = null;
    onError(`Connection failed: ${error.message}`);
    onConnectionChange(false, error.message);
    return false;
  }
}

/**
 * Write raw data to the RX characteristic with chunking support.
 * @param {Buffer} packet - Full packet to write
 * @returns {Promise<boolean>} True if write successful
 */
export async function writePacket(packet) {
  if (!connectedDevice || !rxCharId) {
    console.warn('[BLE] Not connected, cannot write');
    return false;
  }

  try {
    const chunks = chunkPacket(packet);
    console.log(`[BLE] Writing ${chunks.length} chunk(s), total ${packet.length} bytes`);

    for (let i = 0; i < chunks.length; i++) {
      const base64Data = chunks[i].toString('base64');

      await connectedDevice.writeCharacteristicWithoutResponseForService(
        SERVICE_UUID,
        CHAR_UUID_RX,
        base64Data
      );

      // Delay between chunks to match ESP32's vTaskDelay(200)
      if (i < chunks.length - 1) {
        await delay(CHUNK_DELAY_MS);
      }
    }

    return true;
  } catch (error) {
    console.error('[BLE] Write failed:', error.message);
    onError(`Write failed: ${error.message}`);
    return false;
  }
}

/**
 * Send navigation data to the ESP32.
 * @param {Object} nav - Navigation data (title, duration, distance, eta, directions, speed, iconKey)
 * @returns {Promise<boolean>}
 */
export async function sendNavigation(nav) {
  console.log('[BLE] Sending navigation:', JSON.stringify(nav));

  const iconInfo = ICONS[nav.iconKey] || ICONS.UP;
  const iconId = iconInfo.id;
  
  if (lastSentIconId !== iconId) {
    console.log('[BLE] Icon changed, sending new icon packets for', nav.iconKey);
    const iconPackets = buildNavigationIconPackets(iconId, iconInfo.data);
    for (const pkt of iconPackets) {
      await writePacket(pkt);
    }
    lastSentIconId = iconId;
  }

  const packet = buildNavigationPacket(nav, iconId);
  console.log('[BLE] Nav packet hex:', packet.toString('hex'));
  return writePacket(packet);
}

/**
 * Send "stop navigation" command to the ESP32.
 * @returns {Promise<boolean>}
 */
export async function stopNavigation() {
  console.log('[BLE] Stopping navigation');
  lastSentIconId = null;
  const packet = buildStopNavigationPacket();
  return writePacket(packet);
}

/**
 * Sync current time to the ESP32.
 * @returns {Promise<boolean>}
 */
export async function syncTime() {
  console.log('[BLE] Syncing time');
  const packet = buildTimePacket(new Date());
  return writePacket(packet);
}

/**
 * Scan, connect, and set up the full BLE pipeline.
 * @returns {Promise<boolean>} True if connected successfully
 */
export async function scanAndConnect() {
  try {
    const device = await scanForDevice();
    if (!device) {
      onError('ESP32-Nav not found. Make sure the device is powered on.');
      return false;
    }
    return await connectToDevice(device);
  } catch (error) {
    console.error('[BLE] scanAndConnect failed:', error.message);
    onError(error.message);
    return false;
  }
}

/**
 * Disconnect from the current device.
 * @returns {Promise<void>}
 */
export async function disconnect() {
  clearReconnect();
  if (connectedDevice) {
    try {
      await connectedDevice.cancelConnection();
    } catch (e) {
      // Ignore disconnect errors
    }
    connectedDevice = null;
    rxCharId = null;
    txCharId = null;
    lastSentIconId = null;
    onConnectionChange(false, 'Disconnected by user');
  }
}

/**
 * Check if currently connected.
 * @returns {boolean}
 */
export function isConnected() {
  return connectedDevice !== null;
}

/**
 * Get the connected device name.
 * @returns {string | null}
 */
export function getDeviceName() {
  return connectedDevice?.name || null;
}

/**
 * Destroy the BLE manager (cleanup).
 */
export function destroyBLE() {
  clearReconnect();
  if (bleManager) {
    bleManager.destroy();
    bleManager = null;
  }
  connectedDevice = null;
}

// ─── Internal helpers ──────────────────────────────────────────────────────────

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scheduleReconnect() {
  clearReconnect();
  console.log(`[BLE] Will attempt reconnect in ${RECONNECT_DELAY_MS}ms`);
  reconnectTimer = setTimeout(async () => {
    console.log('[BLE] Attempting auto-reconnect...');
    await scanAndConnect();
  }, RECONNECT_DELAY_MS);
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}
