/**
 * BikerApp - Main Screen
 * 
 * Bridges Google Maps navigation notifications to ESP32 via BLE.
 * 
 * Flow:
 *   1. User grants Notification Access permission
 *   2. App scans and connects to ESP32-Nav via BLE
 *   3. Google Maps notifications are intercepted by NotificationListenerService
 *   4. Notification data is parsed and sent to ESP32 using Chronos protocol
 *   5. ESP32 displays navigation on its OLED screen
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  NativeModules,
  NativeEventEmitter,
  Platform,
  PermissionsAndroid,
  AppState,
  Alert,
} from 'react-native';

import {
  initBLE,
  scanAndConnect,
  sendNavigation,
  stopNavigation,
  disconnect,
  isConnected,
  destroyBLE,
} from '../src/bleManager';

import {
  parseNavigationNotification,
  isNavigationNotification,
} from '../src/navigationParser';

const { NavigationNotificationModule } = NativeModules;

// ─── Main App Component ────────────────────────────────────────────────────────
export default function HomeScreen() {
  // Navigation data type
  interface NavData {
    title: string;
    directions: string;
    duration: string;
    distance: string;
    eta: string;
    speed: string;
    rawTitle: string;
    rawText: string;
  }

  // State
  const [bleConnected, setBleConnected] = useState(false);
  const [bleStatus, setBleStatus] = useState('Disconnected');
  const [notifEnabled, setNotifEnabled] = useState(false);
  const [currentNav, setCurrentNav] = useState<NavData | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);

  const appState = useRef(AppState.currentState);
  const logsRef = useRef<string[]>([]);

  // ─── Logging ─────────────────────────────────────────────────────────────
  const addLog = useCallback((message: string) => {
    const time = new Date().toLocaleTimeString();
    const entry = `[${time}] ${message}`;
    logsRef.current = [entry, ...logsRef.current.slice(0, 49)]; // Keep last 50
    setLogs([...logsRef.current]);
    console.log(entry);
  }, []);

  // ─── Request BLE Permissions ─────────────────────────────────────────────
  const requestBLEPermissions = useCallback(async () => {
    if (Platform.OS !== 'android') return true;

    try {
      const permissions = [
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
        PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
      ];

      const results = await PermissionsAndroid.requestMultiple(permissions);
      const allGranted = Object.values(results).every(
        (r) => r === PermissionsAndroid.RESULTS.GRANTED
      );

      if (!allGranted) {
        addLog('⚠️ Some BLE permissions were denied');
      } else {
        addLog('✅ BLE permissions granted');
      }
      return allGranted;
    } catch (error: any) {
      addLog(`❌ Permission error: ${error?.message}`);
      return false;
    }
  }, [addLog]);

  // ─── Check Notification Listener ─────────────────────────────────────────
  const checkNotificationAccess = useCallback(async () => {
    try {
      const enabled = await NavigationNotificationModule.isNotificationServiceEnabled();
      setNotifEnabled(enabled);
      addLog(enabled ? '✅ Notification access granted' : '⚠️ Notification access NOT granted');
      return enabled;
    } catch (error: any) {
      addLog(`❌ Error checking notification access: ${error?.message}`);
      return false;
    }
  }, [addLog]);

  // ─── BLE Connection ──────────────────────────────────────────────────────
  const handleConnect = useCallback(async () => {
    setScanning(true);
    setBleStatus('Scanning...');
    addLog('🔍 Scanning for ESP32-Nav...');

    const connected = await scanAndConnect();
    setScanning(false);

    if (!connected) {
      setBleStatus('Not found');
      addLog('❌ Could not find or connect to ESP32-Nav');
    }
  }, [addLog]);

  const handleDisconnect = useCallback(async () => {
    await disconnect();
    setBleConnected(false);
    setBleStatus('Disconnected');
    setCurrentNav(null);
    addLog('🔌 Disconnected from ESP32');
  }, [addLog]);

  // ─── Initialize ──────────────────────────────────────────────────────────
  useEffect(() => {
    let isMounted = true;

    const init = async () => {
      addLog('🚀 BikerApp starting...');

      // Init BLE manager
      initBLE({
        onConnectionChange: (connected, info) => {
          if (!isMounted) return;
          setBleConnected(connected);
          setBleStatus(connected ? `Connected: ${info}` : info || 'Disconnected');
          addLog(connected ? `✅ BLE connected: ${info}` : `🔌 BLE: ${info}`);
        },
        onDataReceived: (data) => {
          addLog(`📥 ESP32 → [${data.length} bytes]`);
        },
        onScanResult: (name) => {
          addLog(`📡 Found device: ${name}`);
        },
        onError: (error) => {
          addLog(`❌ BLE Error: ${error}`);
        },
      });

      // Request BLE permissions
      await requestBLEPermissions();

      // Check notification access
      await checkNotificationAccess();
    };

    init();

    // Re-check notification access when app returns to foreground
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (appState.current.match(/background/) && nextState === 'active') {
        checkNotificationAccess();
      }
      appState.current = nextState;
    });

    return () => {
      isMounted = false;
      subscription.remove();
      destroyBLE();
    };
  }, []);

  // ─── Listen for Navigation Notifications ─────────────────────────────────
  useEffect(() => {
    const eventEmitter = new NativeEventEmitter(NavigationNotificationModule);

    // Navigation notification received
    const navSub = eventEmitter.addListener('onNavigationNotification', (event) => {
      const { title, text } = event;
      addLog(`🗺️ Maps: "${title}" — "${text}"`);

      // Check if this is actually a navigation instruction
      if (!isNavigationNotification(title, text)) {
        addLog('⏭️ Not a navigation instruction, skipped');
        return;
      }

      // Parse notification into Chronos navigation fields
      const parsed = parseNavigationNotification(title, text);
      setCurrentNav(parsed);
      addLog(`📤 → title: "${parsed.title}", dir: "${parsed.directions}"`);

      // Send to ESP32 if connected
      if (isConnected()) {
        sendNavigation(parsed).then((ok) => {
          addLog(ok ? '✅ Navigation sent to ESP32' : '❌ Failed to send navigation');
        });
      } else {
        addLog('⚠️ Not connected to ESP32, data not sent');
      }
    });

    // Navigation stopped
    const stopSub = eventEmitter.addListener('onNavigationStopped', () => {
      addLog('🛑 Navigation stopped');
      setCurrentNav(null);

      if (isConnected()) {
        stopNavigation().then((ok) => {
          addLog(ok ? '✅ Stop command sent to ESP32' : '❌ Failed to send stop command');
        });
      }
    });

    return () => {
      navSub.remove();
      stopSub.remove();
    };
  }, [addLog]);

  // ─── Render ──────────────────────────────────────────────────────────────
  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <Text style={styles.headerTitle}>🏍️ BikerApp</Text>
        <Text style={styles.headerSubtitle}>ESP32 Navigation Bridge</Text>
      </View>

      <ScrollView style={styles.content} contentContainerStyle={styles.contentInner}>
        {/* Connection Status Card */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>BLE Connection</Text>
          <View style={styles.statusRow}>
            <View style={[styles.statusDot, bleConnected ? styles.dotGreen : styles.dotRed]} />
            <Text style={styles.statusText}>{bleStatus}</Text>
          </View>
          <TouchableOpacity
            style={[styles.button, scanning ? styles.buttonDisabled : (bleConnected ? styles.buttonDanger : styles.buttonPrimary)]}
            onPress={bleConnected ? handleDisconnect : handleConnect}
            disabled={scanning}
          >
            <Text style={styles.buttonText}>
              {scanning ? 'Scanning...' : (bleConnected ? 'Disconnect' : 'Connect to ESP32')}
            </Text>
          </TouchableOpacity>
        </View>

        {/* Notification Access Card */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Notification Access</Text>
          <View style={styles.statusRow}>
            <View style={[styles.statusDot, notifEnabled ? styles.dotGreen : styles.dotRed]} />
            <Text style={styles.statusText}>
              {notifEnabled ? 'Granted' : 'Not Granted'}
            </Text>
          </View>
          {!notifEnabled && (
            <TouchableOpacity
              style={[styles.button, styles.buttonWarning]}
              onPress={() => {
                NavigationNotificationModule.openNotificationSettings();
                addLog('📱 Opening notification settings...');
              }}
            >
              <Text style={styles.buttonText}>Grant Notification Access</Text>
            </TouchableOpacity>
          )}
          <Text style={styles.cardHint}>
            Required to read Google Maps navigation notifications
          </Text>
        </View>

        {/* Current Navigation Card */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Navigation</Text>
          {currentNav ? (
            <View style={styles.navInfo}>
              <View style={styles.navRow}>
                <Text style={styles.navLabel}>Next turn:</Text>
                <Text style={styles.navValue}>{currentNav.title || '—'}</Text>
              </View>
              <View style={styles.navRow}>
                <Text style={styles.navLabel}>Instruction:</Text>
                <Text style={styles.navValue}>{currentNav.directions || '—'}</Text>
              </View>
              <View style={styles.navRow}>
                <Text style={styles.navLabel}>Duration:</Text>
                <Text style={styles.navValue}>{currentNav.duration || '—'}</Text>
              </View>
              <View style={styles.navRow}>
                <Text style={styles.navLabel}>Distance:</Text>
                <Text style={styles.navValue}>{currentNav.distance || '—'}</Text>
              </View>
              <View style={styles.navRow}>
                <Text style={styles.navLabel}>ETA:</Text>
                <Text style={styles.navValue}>{currentNav.eta || '—'}</Text>
              </View>
            </View>
          ) : (
            <Text style={styles.navInactive}>
              Start navigation in Google Maps to see data here
            </Text>
          )}
        </View>

        {/* Logs Card */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Activity Log</Text>
          <View style={styles.logContainer}>
            {logs.map((log, i) => (
              <Text key={i} style={styles.logEntry}>{log}</Text>
            ))}
            {logs.length === 0 && (
              <Text style={styles.logEmpty}>No activity yet</Text>
            )}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0d1117',
  },
  header: {
    paddingTop: 56,
    paddingBottom: 16,
    paddingHorizontal: 20,
    backgroundColor: '#161b22',
    borderBottomWidth: 1,
    borderBottomColor: '#21262d',
  },
  headerTitle: {
    fontSize: 28,
    fontWeight: 'bold',
    color: '#e6edf3',
  },
  headerSubtitle: {
    fontSize: 14,
    color: '#8b949e',
    marginTop: 4,
  },
  content: {
    flex: 1,
  },
  contentInner: {
    padding: 16,
    paddingBottom: 40,
  },
  card: {
    backgroundColor: '#161b22',
    borderRadius: 12,
    padding: 16,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#21262d',
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: '#e6edf3',
    marginBottom: 12,
  },
  cardHint: {
    fontSize: 12,
    color: '#8b949e',
    marginTop: 8,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
  },
  statusDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginRight: 8,
  },
  dotGreen: {
    backgroundColor: '#3fb950',
  },
  dotRed: {
    backgroundColor: '#f85149',
  },
  statusText: {
    fontSize: 15,
    color: '#c9d1d9',
  },
  button: {
    borderRadius: 8,
    paddingVertical: 12,
    paddingHorizontal: 20,
    alignItems: 'center',
  },
  buttonPrimary: {
    backgroundColor: '#238636',
  },
  buttonDanger: {
    backgroundColor: '#da3633',
  },
  buttonWarning: {
    backgroundColor: '#d29922',
  },
  buttonDisabled: {
    backgroundColor: '#30363d',
  },
  buttonText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '600',
  },
  navInfo: {
    gap: 8,
  },
  navRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: '#21262d',
  },
  navLabel: {
    fontSize: 14,
    color: '#8b949e',
    flex: 1,
  },
  navValue: {
    fontSize: 14,
    color: '#e6edf3',
    flex: 2,
    textAlign: 'right',
    fontWeight: '500',
  },
  navInactive: {
    fontSize: 14,
    color: '#484f58',
    fontStyle: 'italic',
    textAlign: 'center',
    paddingVertical: 16,
  },
  logContainer: {
    maxHeight: 200,
  },
  logEntry: {
    fontSize: 11,
    color: '#8b949e',
    fontFamily: Platform.OS === 'android' ? 'monospace' : 'Menlo',
    paddingVertical: 2,
  },
  logEmpty: {
    fontSize: 12,
    color: '#484f58',
    textAlign: 'center',
    paddingVertical: 8,
  },
});
