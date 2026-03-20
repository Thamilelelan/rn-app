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
  SafeAreaView,
  StatusBar
} from 'react-native';
import { Feather, MaterialCommunityIcons } from '@expo/vector-icons';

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
  interface NavData {
    title: string;
    directions: string;
    duration: string;
    distance: string;
    eta: string;
    speed: string;
    iconKey?: string;
    rawTitle: string;
    rawText: string;
  }

  // State
  const [bleConnected, setBleConnected] = useState(false);
  const [bleStatus, setBleStatus] = useState('Disconnected');
  const [notifEnabled, setNotifEnabled] = useState(false);
  const [currentNav, setCurrentNav] = useState<NavData | null>(null);
  const [logs, setLogs] = useState<{msg: string, icon: string, color: string}[]>([]);
  const [scanning, setScanning] = useState(false);

  const appState = useRef(AppState.currentState);
  const logsRef = useRef<{msg: string, icon: string, color: string}[]>([]);

  // ─── Logging ─────────────────────────────────────────────────────────────
  const addLog = useCallback((message: string, icon = 'info', color = '#8b949e') => {
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const entry = { msg: `[${time}] ${message}`, icon, color };
    logsRef.current = [entry, ...logsRef.current.slice(0, 49)];
    setLogs([...logsRef.current]);
    console.log(entry.msg);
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
      const allGranted = Object.values(results).every((r) => r === PermissionsAndroid.RESULTS.GRANTED);
      if (!allGranted) {
        addLog('Some BLE permissions denied', 'alert-triangle', '#f59e0b');
      } else {
        addLog('BLE permissions granted', 'check-circle', '#10b981');
      }
      return allGranted;
    } catch (error: any) {
      addLog(`Permission error: ${error?.message}`, 'x-circle', '#ef4444');
      return false;
    }
  }, [addLog]);

  // ─── Check Notification Listener ─────────────────────────────────────────
  const checkNotificationAccess = useCallback(async () => {
    try {
      const enabled = await NavigationNotificationModule.isNotificationServiceEnabled();
      setNotifEnabled(enabled);
      if (enabled) {
        addLog('Notification access verified', 'check-circle', '#10b981');
      } else {
        addLog('Notification access missing', 'bell-off', '#f59e0b');
      }
      return enabled;
    } catch (error: any) {
      addLog(`Access error: ${error?.message}`, 'alert-circle', '#ef4444');
      return false;
    }
  }, [addLog]);

  // ─── BLE Connection ──────────────────────────────────────────────────────
  const handleConnect = useCallback(async () => {
    setScanning(true);
    setBleStatus('Scanning...');
    addLog('Scanning for ESP32', 'search', '#3b82f6');

    const connected = await scanAndConnect();
    setScanning(false);

    if (!connected) {
      setBleStatus('Not found');
      addLog('Could not connect to ESP32', 'x-circle', '#ef4444');
    }
  }, [addLog]);

  const handleDisconnect = useCallback(async () => {
    await disconnect();
    setBleConnected(false);
    setBleStatus('Disconnected');
    setCurrentNav(null);
    addLog('Disconnected by user', 'bluetooth', '#64748b');
  }, [addLog]);

  // ─── Initialize ──────────────────────────────────────────────────────────
  useEffect(() => {
    let isMounted = true;

    const init = async () => {
      addLog('App booting up...', 'power', '#3b82f6');
      
      initBLE({
        onConnectionChange: (connected, info) => {
          if (!isMounted) return;
          setBleConnected(connected);
          setBleStatus(connected ? `Connected` : info || 'Disconnected');
          addLog(connected ? `BLE Active` : `BLE: ${info}`, connected ? 'bluetooth' : 'bluetooth', connected ? '#10b981' : '#64748b');
        },
        onDataReceived: (data) => {
          // Silent log for raw incoming data to avoid clutter
        },
        onScanResult: (name) => {
          addLog(`Found device: ${name}`, 'smartphone', '#8b5cf6');
        },
        onError: (error) => {
          addLog(`Error: ${error}`, 'alert-circle', '#ef4444');
        },
      });

      await requestBLEPermissions();
      await checkNotificationAccess();
    };

    init();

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

  // ─── Listen for Notifications ────────────────────────────────────────────
  useEffect(() => {
    const eventEmitter = new NativeEventEmitter(NavigationNotificationModule);
    const navSub = eventEmitter.addListener('onNavigationNotification', (event) => {
      const { title, text } = event;
      
      if (!isNavigationNotification(title, text)) {
        return; // Ignore non-navigation updates silently
      }

      const parsed = parseNavigationNotification(title, text);
      setCurrentNav(parsed);
      addLog(`Nav Update: ${parsed.directions}`, 'map-pin', '#3b82f6');

      if (isConnected()) {
        sendNavigation(parsed).catch(() => addLog('Sync failed', 'x', '#ef4444'));
      }
    });

    const stopSub = eventEmitter.addListener('onNavigationStopped', () => {
      addLog('Navigation ended', 'stop-circle', '#f59e0b');
      setCurrentNav(null);

      if (isConnected()) {
        stopNavigation().catch(() => addLog('Stop cmd failed', 'x', '#ef4444'));
      }
    });

    return () => {
      navSub.remove();
      stopSub.remove();
    };
  }, [addLog]);

  // ─── Helpers ─────────────────────────────────────────────────────────────
  const getNavDirectionIcon = (key?: string) => {
    switch (key) {
      case 'LEFT': return 'corner-up-left';
      case 'RIGHT': return 'corner-up-right';
      default: return 'arrow-up';
    }
  };

  // ─── Render ──────────────────────────────────────────────────────────────
  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0f172a" />
      
      {/* Header */}
      <View style={styles.header}>
        <View style={styles.headerTitleRow}>
          <MaterialCommunityIcons name="motorcycle" size={28} color="#3b82f6" />
          <Text style={styles.headerTitle}>BikerApp</Text>
        </View>
        <Text style={styles.headerSubtitle}>Chronos ESP32 Bridge</Text>
      </View>

      <ScrollView style={styles.content} contentContainerStyle={styles.contentInner} showsVerticalScrollIndicator={false}>
        
        {/* Navigation Display Card */}
        <View style={[styles.card, styles.highlightCard]}>
          <View style={styles.cardHeader}>
            <Feather name="map" size={20} color="#60a5fa" />
            <Text style={styles.cardTitle}>Live Navigation</Text>
          </View>
          
          {currentNav ? (
            <View style={styles.navActiveContainer}>
              <View style={styles.navTopRow}>
                <View style={styles.iconBox}>
                  <Feather name={getNavDirectionIcon(currentNav.iconKey)} size={36} color="#ffffff" />
                </View>
                <View style={styles.navPrimaryInfo}>
                  <Text style={styles.navTitle} numberOfLines={1}>{currentNav.title || 'Proceed'}</Text>
                  <Text style={styles.navDirections} numberOfLines={2}>{currentNav.directions || 'Follow route'}</Text>
                </View>
              </View>
              <View style={styles.navStatsRow}>
                <View style={styles.navStatItem}>
                  <Feather name="clock" size={14} color="#94a3b8" />
                  <Text style={styles.navStatText}>{currentNav.duration || '--'}</Text>
                </View>
                <View style={styles.navStatItem}>
                  <Feather name="navigation" size={14} color="#94a3b8" />
                  <Text style={styles.navStatText}>{currentNav.distance || '--'}</Text>
                </View>
                <View style={styles.navStatItem}>
                  <Feather name="calendar" size={14} color="#94a3b8" />
                  <Text style={styles.navStatText}>{currentNav.eta || '--'}</Text>
                </View>
              </View>
            </View>
          ) : (
            <View style={styles.navEmptyContainer}>
              <Feather name="compass" size={48} color="#334155" />
              <Text style={styles.navEmptyText}>No active route</Text>
              <Text style={styles.navEmptySub}>Start navigation in Google Maps</Text>
            </View>
          )}
        </View>

        {/* Connection Card */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Feather name="bluetooth" size={20} color="#cbd5e1" />
            <Text style={styles.cardTitle}>Device Connection</Text>
          </View>
          <View style={styles.statusRow}>
            <View style={[styles.statusDot, bleConnected ? styles.dotGreen : styles.dotGray]} />
            <Text style={styles.statusText}>{bleStatus}</Text>
          </View>
          <TouchableOpacity
            style={[styles.button, scanning ? styles.buttonDisabled : (bleConnected ? styles.buttonDanger : styles.buttonPrimary)]}
            onPress={bleConnected ? handleDisconnect : handleConnect}
            disabled={scanning}
            activeOpacity={0.8}
          >
            <Feather name={bleConnected ? "x" : "link"} size={18} color="#fff" />
            <Text style={styles.buttonText}>
              {scanning ? 'Looking for device...' : (bleConnected ? 'Disconnect ESP32' : 'Connect ESP32')}
            </Text>
          </TouchableOpacity>
        </View>

        {/* Permissions Card */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Feather name="shield" size={20} color="#cbd5e1" />
            <Text style={styles.cardTitle}>System Access</Text>
          </View>
          <View style={styles.statusRow}>
            <View style={[styles.statusDot, notifEnabled ? styles.dotGreen : styles.dotRed]} />
            <Text style={styles.statusText}>
              {notifEnabled ? 'Notifications Synced' : 'Notifications Blocked'}
            </Text>
          </View>
          {!notifEnabled && (
            <TouchableOpacity
              style={[styles.button, styles.buttonWarning]}
              onPress={() => {
                NavigationNotificationModule.openNotificationSettings();
                addLog('Opening settings', 'settings', '#8b949e');
              }}
              activeOpacity={0.8}
            >
              <Feather name="unlock" size={18} color="#fff" />
              <Text style={styles.buttonText}>Grant Access</Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Logs */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Feather name="terminal" size={20} color="#cbd5e1" />
            <Text style={styles.cardTitle}>Activity Stream</Text>
          </View>
          <View style={styles.logContainer}>
            {logs.map((log, i) => (
              <View key={i} style={styles.logRow}>
                <Feather name={log.icon as any} size={14} color={log.color} style={{marginTop: 2}} />
                <Text style={styles.logText}>{log.msg}</Text>
              </View>
            ))}
            {logs.length === 0 && (
              <Text style={styles.logEmptyText}>System ready</Text>
            )}
          </View>
        </View>

      </ScrollView>
    </SafeAreaView>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0f172a',
  },
  header: {
    paddingTop: Platform.OS === 'android' ? 40 : 20,
    paddingBottom: 24,
    paddingHorizontal: 24,
    backgroundColor: '#0f172a',
  },
  headerTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  headerTitle: {
    fontSize: 28,
    fontWeight: '800',
    color: '#f8fafc',
    letterSpacing: -0.5,
  },
  headerSubtitle: {
    fontSize: 15,
    color: '#94a3b8',
    marginTop: 6,
    fontWeight: '500',
  },
  content: {
    flex: 1,
  },
  contentInner: {
    padding: 20,
    gap: 20,
    paddingBottom: 60,
  },
  card: {
    backgroundColor: '#1e293b',
    borderRadius: 20,
    padding: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.1,
    shadowRadius: 12,
    elevation: 5,
    borderWidth: 1,
    borderColor: '#334155',
  },
  highlightCard: {
    backgroundColor: '#1e293b',
    borderColor: '#3b82f6',
    borderWidth: 1,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 16,
  },
  cardTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: '#f8fafc',
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 20,
    backgroundColor: '#0f172a',
    padding: 12,
    borderRadius: 12,
  },
  statusDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginRight: 12,
  },
  dotGreen: { backgroundColor: '#10b981', shadowColor: '#10b981', shadowOpacity: 0.5, shadowRadius: 4, shadowOffset: {width: 0, height: 0} },
  dotRed: { backgroundColor: '#ef4444', shadowColor: '#ef4444', shadowOpacity: 0.5, shadowRadius: 4, shadowOffset: {width: 0, height: 0} },
  dotGray: { backgroundColor: '#64748b' },
  statusText: {
    fontSize: 15,
    color: '#cbd5e1',
    fontWeight: '600',
  },
  button: {
    borderRadius: 14,
    paddingVertical: 14,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  buttonPrimary: { backgroundColor: '#3b82f6' },
  buttonDanger: { backgroundColor: '#ef4444' },
  buttonWarning: { backgroundColor: '#f59e0b' },
  buttonDisabled: { backgroundColor: '#334155' },
  buttonText: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '700',
  },
  navActiveContainer: {
    backgroundColor: '#0f172a',
    borderRadius: 16,
    padding: 16,
  },
  navTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    marginBottom: 16,
  },
  iconBox: {
    width: 64,
    height: 64,
    backgroundColor: '#2563eb',
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#2563eb',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 8,
  },
  navPrimaryInfo: {
    flex: 1,
    justifyContent: 'center',
  },
  navTitle: {
    fontSize: 24,
    fontWeight: '800',
    color: '#f8fafc',
    marginBottom: 4,
  },
  navDirections: {
    fontSize: 15,
    color: '#cbd5e1',
    lineHeight: 20,
  },
  navStatsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    borderTopWidth: 1,
    borderTopColor: '#334155',
    paddingTop: 16,
  },
  navStatItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  navStatText: {
    fontSize: 14,
    color: '#94a3b8',
    fontWeight: '600',
  },
  navEmptyContainer: {
    paddingVertical: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#0f172a',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#334155',
    borderStyle: 'dashed',
  },
  navEmptyText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#94a3b8',
    marginTop: 12,
  },
  navEmptySub: {
    fontSize: 13,
    color: '#64748b',
    marginTop: 4,
  },
  logContainer: {
    backgroundColor: '#0f172a',
    padding: 12,
    borderRadius: 12,
    maxHeight: 200,
  },
  logRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginBottom: 6,
  },
  logText: {
    fontSize: 12,
    color: '#94a3b8',
    fontFamily: Platform.OS === 'android' ? 'monospace' : 'Menlo',
    flex: 1,
  },
  logEmptyText: {
    fontSize: 13,
    color: '#64748b',
    textAlign: 'center',
    paddingVertical: 12,
    fontStyle: 'italic',
  }
});
