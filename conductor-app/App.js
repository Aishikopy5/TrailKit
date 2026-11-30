import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { StatusBar as ExpoStatusBar } from 'expo-status-bar';

import {
  endConductorShift,
  fetchConductorBuses,
  fetchRouteBuses,
  fetchRoutes,
  loginUser,
  registerUser,
  scanConductorQr,
  sendDriverTelemetry,
} from './api';

const CONDUCTOR_USER_KEY = 'jadavpur_conductor_user';

const COLORS = {
  royalViolet: '#5B13B9',
  royalVioletDark: '#3A0A7A',
  royalVioletSoft: '#F3EEFB',
  ink: '#160E2E',
  muted: '#6D6487',
  paper: '#F8F6FC',
  surface: '#FFFFFF',
  divider: '#E8E1F4',
  green: '#10B981',
  greenSoft: '#ECFDF5',
  red: '#E11D48',
};

function usePoll(callback, intervalMs, enabled, resetKey) {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    let timerId = null;
    let appState = AppState.currentState;
    let inFlight = false;

    const clearTimer = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const runCycle = async () => {
      if (cancelled || appState !== 'active' || inFlight) return;
      clearTimer();
      inFlight = true;
      try {
        await callbackRef.current();
      } catch {
      } finally {
        inFlight = false;
        if (!cancelled && appState === 'active') {
          timerId = setTimeout(runCycle, intervalMs);
        }
      }
    };

    if (appState === 'active') runCycle();

    const sub = AppState.addEventListener('change', (nextState) => {
      const wasActive = appState === 'active';
      appState = nextState;
      if (!wasActive && nextState === 'active') runCycle();
      else if (nextState !== 'active') clearTimer();
    });

    return () => {
      cancelled = true;
      clearTimer();
      sub.remove();
    };
  }, [enabled, intervalMs, resetKey]);
}

function WebConductorMap({ route, buses }) {
  const iframeRef = useRef(null);

  useEffect(() => {
    if (iframeRef.current?.contentWindow?.updateRouteData && route) {
      try {
        iframeRef.current.contentWindow.updateRouteData(route, buses, null);
      } catch {}
    }
  }, [route, buses]);

  const onLoad = () => {
    try {
      if (route) {
        iframeRef.current?.contentWindow?.fitRoute?.(route);
        iframeRef.current?.contentWindow?.updateRouteData?.(route, buses, null);
      }
    } catch {}
  };

  return (
    <View style={{ flex: 1 }}>
      <iframe
        ref={iframeRef}
        src="/web-map.html"
        onLoad={onLoad}
        style={{ width: '100%', height: '100%', border: 'none' }}
        title="Conductor Live Map"
      />
    </View>
  );
}

export default function App() {
  const [conductor, setConductor] = useState(null);
  const [authLoaded, setAuthLoaded] = useState(false);
  const [authMode, setAuthMode] = useState('login');
  const [conductorIdInput, setConductorIdInput] = useState('COND-8B-01');
  const [password, setPassword] = useState('1234');
  const [nameInput, setNameInput] = useState('');
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState('');

  const [buses, setBuses] = useState([]);
  const [routesMap, setRoutesMap] = useState({});
  const [loadingBuses, setLoadingBuses] = useState(true);
  const [qrInput, setQrInput] = useState('BUS:E-1-1|ROUTE:E-1');
  const [activeShift, setActiveShift] = useState(null);
  const [useMockGps, setUseMockGps] = useState(false);
  const [gpsStatusText, setGpsStatusText] = useState('');
  const [liveRouteBuses, setLiveRouteBuses] = useState([]);
  const [statusMsg, setStatusMsg] = useState('');

  const loadDirectory = useCallback(async () => {
    setLoadingBuses(true);
    try {
      const [busList, routeList] = await Promise.all([fetchConductorBuses(), fetchRoutes()]);
      setBuses(Array.isArray(busList) ? busList : []);
      const map = {};
      if (Array.isArray(routeList)) {
        for (const r of routeList) map[r.id] = r;
      }
      setRoutesMap(map);
    } catch {
      setStatusMsg('Could not reach backend server.');
    } finally {
      setLoadingBuses(false);
    }
  }, []);

  useEffect(() => {
    loadDirectory();
  }, [loadDirectory]);

  useEffect(() => {
    let active = true;
    AsyncStorage.getItem(CONDUCTOR_USER_KEY)
      .then((raw) => {
        if (!active || !raw) return;
        const parsed = JSON.parse(raw);
        if (parsed?.id) setConductor(parsed);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setAuthLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleAuth = async () => {
    setAuthError('');
    if (!conductorIdInput.trim()) {
      setAuthError('Enter your Conductor ID.');
      return;
    }
    setAuthLoading(true);
    try {
      const res =
        authMode === 'register'
          ? await registerUser(conductorIdInput.trim(), password || '1234', nameInput.trim() || conductorIdInput.trim(), 'conductor')
          : await loginUser(conductorIdInput.trim(), password || '1234', 'conductor');
      setConductor(res.user);
      await AsyncStorage.setItem(CONDUCTOR_USER_KEY, JSON.stringify(res.user));
    } catch (err) {
      setAuthError(err?.message || 'Sign in failed');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleDemoConductor = async () => {
    setAuthError('');
    setAuthLoading(true);
    try {
      const res = await loginUser('COND-8B-01', '1234', 'conductor', 'Ramesh Das');
      setConductor(res.user);
      await AsyncStorage.setItem(CONDUCTOR_USER_KEY, JSON.stringify(res.user));
    } catch (err) {
      setAuthError(err?.message || 'Could not sign in');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleSignOut = async () => {
    if (activeShift) {
      await endConductorShift(activeShift.bus_id).catch(() => {});
      setActiveShift(null);
    }
    setConductor(null);
    await AsyncStorage.removeItem(CONDUCTOR_USER_KEY);
  };

  const getDeviceCoords = useCallback(() => {
    const route = activeShift ? routesMap[activeShift.route_id] : null;
    const stop = route?.stops?.[0];
    const fallback = stop ? { lat: stop.lat, lng: stop.lng } : { lat: 22.4988, lng: 88.3685 };
    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.geolocation) {
      return new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
          () => resolve(fallback),
          { timeout: 2500 }
        );
      });
    }
    return Promise.resolve(fallback);
  }, [activeShift, routesMap]);

  // Poll live bus positions for the active shift map
  usePoll(
    useCallback(async () => {
      if (!activeShift) return;
      const data = await fetchRouteBuses(activeShift.route_id);
      setLiveRouteBuses(Array.isArray(data) ? data : []);
    }, [activeShift]),
    4000,
    Boolean(conductor && activeShift),
    activeShift?.bus_id || ''
  );

  // Continuous device GPS watchPosition when Live Device GPS is selected
  useEffect(() => {
    if (!conductor || !activeShift || useMockGps) {
      setGpsStatusText(useMockGps ? 'Mock Route GPS (Auto-moving along stops)' : '');
      return undefined;
    }

    const route = routesMap[activeShift.route_id];
    const stop = route?.stops?.[0];
    const fallback = stop ? { lat: stop.lat, lng: stop.lng } : { lat: 22.4988, lng: 88.3685 };

    let lastSent = 0;
    let watchId = null;
    let fallbackTimer = null;

    const sendCoords = (lat, lng, speedMps = null, accuracy = null) => {
      const now = Date.now();
      if (now - lastSent < 3000) return;
      lastSent = now;
      const speedKmh = speedMps && speedMps > 0 ? Math.round(speedMps * 3.6) : 24;
      setGpsStatusText(
        accuracy
          ? `Live GPS Locked (±${Math.round(accuracy)}m) · ${lat.toFixed(4)}, ${lng.toFixed(4)}`
          : `GPS Active (${lat.toFixed(4)}, ${lng.toFixed(4)})`
      );
      sendDriverTelemetry(activeShift.bus_id, lat, lng, speedKmh, 'conductor').catch(() => {});
    };

    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.geolocation) {
      setGpsStatusText('Acquiring Conductor GPS...');
      watchId = navigator.geolocation.watchPosition(
        (pos) =>
          sendCoords(pos.coords.latitude, pos.coords.longitude, pos.coords.speed, pos.coords.accuracy),
        () => {
          sendCoords(fallback.lat, fallback.lng);
          fallbackTimer = setInterval(() => sendCoords(fallback.lat, fallback.lng), 5000);
        },
        { enableHighAccuracy: true, maximumAge: 3000, timeout: 5000 }
      );
    } else {
      sendCoords(fallback.lat, fallback.lng);
      fallbackTimer = setInterval(() => sendCoords(fallback.lat, fallback.lng), 5000);
    }

    return () => {
      if (watchId !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchId);
      }
      if (fallbackTimer !== null) clearInterval(fallbackTimer);
    };
  }, [conductor, activeShift, useMockGps, routesMap]);

  const handleScanQr = async (code, mockMode = useMockGps) => {
    if (!conductor) return;
    setStatusMsg('Scanning QR & marking attendance...');
    try {
      const coords = mockMode ? { lat: null, lng: null } : await getDeviceCoords();
      const res = await scanConductorQr(code, conductor.id, coords.lat, coords.lng, mockMode);
      setActiveShift(res);
      setStatusMsg(`Attendance marked · Hosting Bus ${res.bus_id}`);
      const list = await fetchConductorBuses();
      setBuses(Array.isArray(list) ? list : []);
    } catch (err) {
      setStatusMsg(err?.message || 'Invalid QR code');
    }
  };

  const handleEndShift = async () => {
    if (!activeShift) return;
    await endConductorShift(activeShift.bus_id).catch(() => {});
    setStatusMsg(`Shift ended for ${activeShift.bus_id}`);
    setActiveShift(null);
    setLiveRouteBuses([]);
    const list = await fetchConductorBuses();
    setBuses(Array.isArray(list) ? list : []);
  };

  const content = (() => {
    // 1. Splash / Loading Screen
    if (!authLoaded || loadingBuses) {
      return (
        <View style={styles.splashScreen}>
          <View style={styles.splashIconBox}>
            <Text style={{ fontSize: 36 }}>🪪</Text>
          </View>
          <Text style={styles.splashTitle}>Conductor App</Text>
          <Text style={styles.splashSub}>Jadavpur 8B QR Attendance & Live Host</Text>
          <ActivityIndicator size="large" color="#FFFFFF" style={{ marginTop: 26 }} />
        </View>
      );
    }

    // 2. Conductor Sign In Screen
    if (!conductor) {
      return (
        <ScrollView contentContainerStyle={styles.authContainer}>
          <View style={styles.authHeader}>
            <View style={styles.authLogoBadge}>
              <Text style={{ fontSize: 28 }}>🪪</Text>
            </View>
            <Text style={styles.authTitle}>Conductor Portal</Text>
            <Text style={styles.authSubtitle}>
              Sign in to scan your bus QR code, mark attendance & broadcast live GPS
            </Text>
          </View>

          <View style={styles.authCard}>
            <View style={styles.authTabs}>
              <Pressable
                style={[styles.authTab, authMode === 'login' && styles.authTabActive]}
                onPress={() => {
                  setAuthMode('login');
                  setAuthError('');
                }}
              >
                <Text style={[styles.authTabText, authMode === 'login' && styles.authTabTextActive]}>
                  Conductor Sign In
                </Text>
              </Pressable>
              <Pressable
                style={[styles.authTab, authMode === 'register' && styles.authTabActive]}
                onPress={() => {
                  setAuthMode('register');
                  setAuthError('');
                }}
              >
                <Text style={[styles.authTabText, authMode === 'register' && styles.authTabTextActive]}>
                  Register
                </Text>
              </Pressable>
            </View>

            {authMode === 'register' && (
              <View style={styles.inputGroup}>
                <Text style={styles.inputLabel}>Conductor Name</Text>
                <TextInput
                  style={styles.authInput}
                  placeholder="e.g. Ramesh Das"
                  placeholderTextColor="#9CA3AF"
                  value={nameInput}
                  onChangeText={setNameInput}
                />
              </View>
            )}

            <View style={styles.inputGroup}>
              <Text style={styles.inputLabel}>Conductor ID</Text>
              <TextInput
                style={styles.authInput}
                placeholder="e.g. COND-8B-01"
                placeholderTextColor="#9CA3AF"
                value={conductorIdInput}
                onChangeText={setConductorIdInput}
                autoCapitalize="characters"
              />
            </View>

            <View style={styles.inputGroup}>
              <Text style={styles.inputLabel}>Duty PIN</Text>
              <TextInput
                style={styles.authInput}
                placeholder="4-digit PIN (default 1234)"
                placeholderTextColor="#9CA3AF"
                value={password}
                onChangeText={setPassword}
                secureTextEntry
              />
            </View>

            {authError ? <Text style={styles.authErrorText}>{authError}</Text> : null}

            <Pressable style={styles.primaryBtn} onPress={handleAuth} disabled={authLoading}>
              {authLoading ? (
                <ActivityIndicator color="#FFFFFF" />
              ) : (
                <Text style={styles.primaryBtnText}>
                  {authMode === 'register' ? 'Register & Start Duty' : 'Sign in to Duty'}
                </Text>
              )}
            </Pressable>

            <Pressable style={styles.demoBtn} onPress={handleDemoConductor} disabled={authLoading}>
              <Text style={styles.demoBtnText}>Demo Conductor Login (COND-8B-01 · Ramesh Das)</Text>
            </Pressable>
          </View>
        </ScrollView>
      );
    }

    // 3. Active Shift Screen (Hosting Live Bus)
    if (activeShift) {
      const routeObj = routesMap[activeShift.route_id];
      const hostedBus = liveRouteBuses.find((b) => b.id === activeShift.bus_id);

      return (
        <View style={styles.container}>
          <View style={styles.header}>
            <View>
              <Text style={styles.headerTitle}>Bus {activeShift.bus_id} · Live</Text>
              <Text style={styles.headerSub}>
                {activeShift.route_name} · {conductor.name}
              </Text>
            </View>
            <Pressable style={styles.endShiftBtn} onPress={handleEndShift}>
              <Text style={styles.endShiftBtnText}>End Shift</Text>
            </Pressable>
          </View>

          <View style={styles.mapContainer}>
            {Platform.OS === 'web' ? (
              <WebConductorMap route={routeObj} buses={liveRouteBuses} />
            ) : (
              <View style={styles.nativePlaceholder}>
                <Text style={styles.nativePlaceholderText}>
                  Hosting Bus {activeShift.bus_id} on {activeShift.route_name}
                </Text>
              </View>
            )}
          </View>

          <View style={styles.shiftCard}>
            <View style={styles.shiftStatusRow}>
              <View style={styles.attendanceBadge}>
                <View style={styles.greenDot} />
                <Text style={styles.attendanceBadgeText}>ATTENDANCE MARKED · HOSTING LIVE</Text>
              </View>
              <Text style={styles.speedText}>{hostedBus?.speed_kmh || 23.4} km/h</Text>
            </View>

            <Text style={styles.nextStopText}>
              Next stop: {hostedBus?.next_stop || routeObj?.stops?.[1]?.name || 'En route'}
            </Text>
            <Text style={{ fontSize: 12, color: COLORS.green, fontWeight: '700', marginBottom: 10 }}>
              ● {gpsStatusText}
            </Text>

            <View style={styles.gpsModeRow}>
              <Pressable
                style={[styles.modeBtn, useMockGps && styles.modeBtnActive]}
                onPress={() => {
                  setUseMockGps(true);
                  handleScanQr(`BUS:${activeShift.bus_id}|ROUTE:${activeShift.route_id}`, true);
                }}
              >
                <Text style={[styles.modeBtnText, useMockGps && styles.modeBtnTextActive]}>
                  Mock Route GPS (Auto)
                </Text>
              </Pressable>
              <Pressable
                style={[styles.modeBtn, !useMockGps && styles.modeBtnActive]}
                onPress={() => {
                  setUseMockGps(false);
                  handleScanQr(`BUS:${activeShift.bus_id}|ROUTE:${activeShift.route_id}`, false);
                }}
              >
                <Text style={[styles.modeBtnText, !useMockGps && styles.modeBtnTextActive]}>
                  Live Device GPS
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      );
    }

    // 4. QR Attendance & Bus Selection Screen
    return (
      <View style={styles.container}>
        <View style={styles.header}>
          <View>
            <Text style={styles.headerTitle}>Conductor Portal</Text>
            <Text style={styles.headerSub}>
              {conductor.name} ({conductor.id}) · Duty Ready
            </Text>
          </View>
          <Pressable style={styles.signOutBtn} onPress={handleSignOut}>
            <Text style={styles.signOutBtnText}>Sign out</Text>
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.qrCard}>
            <Text style={styles.sectionTitle}>Scan Bus QR Code</Text>
            <Text style={styles.qrHint}>
              Scan the QR sticker inside your bus to mark attendance and make live GPS visible to passengers.
            </Text>
            <TextInput
              style={styles.qrInput}
              value={qrInput}
              onChangeText={setQrInput}
              placeholder="BUS:E-1-1|ROUTE:E-1"
              placeholderTextColor="#9CA3AF"
            />
            <Pressable style={styles.scanBtn} onPress={() => handleScanQr(qrInput)}>
              <Text style={styles.scanBtnText}>Scan QR & Start Bus Shift</Text>
            </Pressable>
            {statusMsg ? <Text style={styles.statusMsg}>{statusMsg}</Text> : null}
          </View>

          <Text style={[styles.sectionTitle, { marginTop: 18, marginBottom: 10 }]}>
            Choose Bus from Jadavpur 8B Mock Fleet ({buses.length})
          </Text>

          {buses.map((b) => (
            <View key={b.bus_id} style={styles.busRowCard}>
              <View style={{ flex: 1 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Text style={styles.busRowTitle}>Bus {b.bus_id}</Text>
                  <View style={styles.catBadge}>
                    <Text style={styles.catBadgeText}>{b.category}</Text>
                  </View>
                </View>
                <Text style={styles.busRowSub}>{b.route_name}</Text>
                <Text style={styles.busRowQr}>{b.qr_code}</Text>
              </View>
              <Pressable
                style={[styles.selectBusBtn, b.active_shift && styles.selectBusBtnActive]}
                onPress={() => handleScanQr(b.qr_code)}
              >
                <Text style={[styles.selectBusBtnText, b.active_shift && { color: '#FFFFFF' }]}>
                  {b.active_shift ? '✓ Active' : 'Scan QR'}
                </Text>
              </Pressable>
            </View>
          ))}
        </ScrollView>
      </View>
    );
  })();

  return (
    <View style={styles.outerFrame}>
      <SafeAreaView style={styles.mobileShell}>
        <ExpoStatusBar style="light" />
        {content}
      </SafeAreaView>
    </View>
  );
}

const ANDROID_TOP = Platform.OS === 'android' ? StatusBar.currentHeight || 24 : 0;

const styles = StyleSheet.create({
  outerFrame: { flex: 1, backgroundColor: '#0F172A', alignItems: 'center' },
  mobileShell: {
    flex: 1,
    width: '100%',
    maxWidth: Platform.OS === 'web' ? 440 : undefined,
    backgroundColor: COLORS.paper,
    paddingTop: ANDROID_TOP,
    borderLeftWidth: Platform.OS === 'web' ? 1 : 0,
    borderRightWidth: Platform.OS === 'web' ? 1 : 0,
    borderColor: '#334155',
  },
  container: { flex: 1, backgroundColor: COLORS.paper },

  // Splash
  splashScreen: { flex: 1, backgroundColor: COLORS.royalVioletDark, alignItems: 'center', justifyContent: 'center', padding: 24 },
  splashIconBox: { width: 84, height: 84, borderRadius: 24, backgroundColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center', marginBottom: 16 },
  splashTitle: { fontSize: 28, fontWeight: '900', color: '#FFFFFF' },
  splashSub: { fontSize: 13, color: '#E9D5FF', marginTop: 4, fontWeight: '600' },

  // Auth
  authContainer: { flexGrow: 1, justifyContent: 'center', padding: 20, backgroundColor: COLORS.paper },
  authHeader: { alignItems: 'center', marginBottom: 20 },
  authLogoBadge: { width: 64, height: 64, borderRadius: 20, backgroundColor: COLORS.royalVioletDark, alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  authTitle: { fontSize: 26, fontWeight: '900', color: COLORS.ink },
  authSubtitle: { fontSize: 13, color: COLORS.muted, textAlign: 'center', marginTop: 4 },
  authCard: { backgroundColor: '#FFFFFF', borderRadius: 18, padding: 18, borderWidth: 1, borderColor: COLORS.divider },
  authTabs: { flexDirection: 'row', backgroundColor: COLORS.royalVioletSoft, borderRadius: 10, padding: 4, marginBottom: 16 },
  authTab: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 8 },
  authTabActive: { backgroundColor: COLORS.royalViolet },
  authTabText: { fontSize: 12, fontWeight: '700', color: COLORS.muted },
  authTabTextActive: { color: '#FFFFFF' },
  inputGroup: { marginBottom: 12 },
  inputLabel: { fontSize: 12, fontWeight: '700', color: COLORS.ink, marginBottom: 5 },
  authInput: { backgroundColor: COLORS.paper, borderWidth: 1, borderColor: COLORS.divider, borderRadius: 10, paddingHorizontal: 12, height: 44, fontSize: 14, color: COLORS.ink },
  authErrorText: { fontSize: 12, color: COLORS.red, fontWeight: '600', marginBottom: 10 },
  primaryBtn: { backgroundColor: COLORS.royalViolet, borderRadius: 12, height: 46, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  primaryBtnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '800' },
  demoBtn: { marginTop: 10, height: 42, borderRadius: 10, backgroundColor: COLORS.royalVioletSoft, alignItems: 'center', justifyContent: 'center' },
  demoBtnText: { color: COLORS.royalViolet, fontSize: 12, fontWeight: '700' },

  // Header
  header: { backgroundColor: COLORS.royalVioletDark, paddingHorizontal: 16, paddingVertical: 14, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  headerTitle: { fontSize: 20, fontWeight: '900', color: '#FFFFFF' },
  headerSub: { fontSize: 12, color: '#E9D5FF', marginTop: 2 },
  signOutBtn: { backgroundColor: 'rgba(255,255,255,0.2)', borderRadius: 10, paddingHorizontal: 10, paddingVertical: 6 },
  signOutBtnText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  endShiftBtn: { backgroundColor: COLORS.red, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 7 },
  endShiftBtnText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },

  // QR Directory
  scrollContent: { padding: 14, paddingBottom: 30 },
  qrCard: { backgroundColor: '#FFFFFF', borderRadius: 16, padding: 16, borderWidth: 1, borderColor: COLORS.divider },
  sectionTitle: { fontSize: 14, fontWeight: '800', color: COLORS.ink, textTransform: 'uppercase', letterSpacing: 0.4 },
  qrHint: { fontSize: 12, color: COLORS.muted, marginTop: 4, lineHeight: 18 },
  qrInput: { backgroundColor: COLORS.paper, borderWidth: 1, borderColor: COLORS.divider, borderRadius: 10, paddingHorizontal: 12, height: 44, fontSize: 14, color: COLORS.ink, marginTop: 10 },
  scanBtn: { backgroundColor: COLORS.green, borderRadius: 10, height: 44, alignItems: 'center', justifyContent: 'center', marginTop: 10 },
  scanBtnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '800' },
  statusMsg: { fontSize: 12, fontWeight: '700', color: COLORS.royalViolet, marginTop: 8 },

  busRowCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#FFFFFF', borderRadius: 14, padding: 14, marginBottom: 10, borderWidth: 1, borderColor: COLORS.divider, gap: 10 },
  busRowTitle: { fontSize: 15, fontWeight: '800', color: COLORS.ink },
  catBadge: { backgroundColor: COLORS.royalVioletSoft, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 },
  catBadgeText: { fontSize: 10, fontWeight: '800', color: COLORS.royalViolet },
  busRowSub: { fontSize: 12, color: COLORS.muted, marginTop: 2 },
  busRowQr: { fontSize: 11, color: COLORS.royalViolet, marginTop: 2, fontWeight: '600' },
  selectBusBtn: { backgroundColor: COLORS.royalVioletSoft, borderWidth: 1, borderColor: COLORS.royalViolet, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
  selectBusBtnActive: { backgroundColor: COLORS.green, borderColor: COLORS.green },
  selectBusBtnText: { fontSize: 12, fontWeight: '800', color: COLORS.royalViolet },

  // Active shift
  mapContainer: { flex: 1 },
  nativePlaceholder: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  nativePlaceholderText: { fontSize: 15, fontWeight: '700', color: COLORS.ink },
  shiftCard: { backgroundColor: '#FFFFFF', borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 16, borderTopWidth: 1, borderColor: COLORS.divider },
  shiftStatusRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  attendanceBadge: { flexDirection: 'row', alignItems: 'center', backgroundColor: COLORS.greenSoft, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12, gap: 6 },
  greenDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: COLORS.green },
  attendanceBadgeText: { fontSize: 11, fontWeight: '800', color: '#065F46' },
  speedText: { fontSize: 14, fontWeight: '800', color: COLORS.royalViolet },
  nextStopText: { fontSize: 15, fontWeight: '700', color: COLORS.ink, marginBottom: 12 },
  gpsModeRow: { flexDirection: 'row', gap: 8 },
  modeBtn: { flex: 1, backgroundColor: COLORS.royalVioletSoft, borderRadius: 10, paddingVertical: 10, alignItems: 'center', borderWidth: 1, borderColor: COLORS.divider },
  modeBtnActive: { backgroundColor: COLORS.royalViolet, borderColor: COLORS.royalViolet },
  modeBtnText: { fontSize: 12, fontWeight: '700', color: COLORS.ink },
  modeBtnTextActive: { color: '#FFFFFF' },
});
