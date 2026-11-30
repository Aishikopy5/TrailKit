import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  FlatList,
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
import MapView, { Marker, Polyline } from 'react-native-maps';
import { StatusBar as ExpoStatusBar } from 'expo-status-bar';

import {
  endConductorShift,
  fetchArrivals,
  fetchConductorBuses,
  fetchRouteBuses,
  fetchRoutes,
  loginUser,
  registerUser,
  scanConductorQr,
  sendCrowdReport,
  sendDriverTelemetry,
  sendPassengerTelemetry,
  stopPassengerTelemetry,
} from './api';
import { API_URL } from './config';

const STOPS_STORAGE_KEY = 'jadavpur_transit_saved_stops';
const USER_STORAGE_KEY = 'jadavpur_passenger_user';
const HOME_POLL_MS = 10000;
const ROUTE_POLL_MS = 4000;

const COLORS = {
  royalViolet: '#5B13B9',
  royalVioletDark: '#410B89',
  royalVioletSoft: '#F3EEFB',
  royalVioletMuted: '#DDD0F7',
  accentViolet: '#8B5CF6',
  ink: '#160E2E',
  muted: '#6D6487',
  paper: '#F8F6FC',
  surface: '#FFFFFF',
  divider: '#E8E1F4',
  dueAccent: '#E11D48',
  green: '#10B981',
};

function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (v) => (v * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function formatArrivalClock(etaSec) {
  if (etaSec === null || etaSec === undefined || Number.isNaN(etaSec)) {
    return '--:--';
  }
  const arrivalDate = new Date(Date.now() + etaSec * 1000);
  return arrivalDate.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function formatEta(etaSec) {
  if (etaSec === null || etaSec === undefined || Number.isNaN(etaSec)) {
    return { text: '--', isDue: false };
  }
  if (etaSec < 45) {
    return { text: 'Due', isDue: true };
  }
  return { text: `${Math.ceil(etaSec / 60)} min`, isDue: false };
}

function getRouteInitialRegion(stops) {
  if (!stops || stops.length === 0) {
    return { latitude: 22.4988, longitude: 88.3685, latitudeDelta: 0.05, longitudeDelta: 0.05 };
  }
  let minLat = stops[0].lat, maxLat = stops[0].lat;
  let minLng = stops[0].lng, maxLng = stops[0].lng;
  for (const s of stops) {
    if (s.lat < minLat) minLat = s.lat;
    if (s.lat > maxLat) maxLat = s.lat;
    if (s.lng < minLng) minLng = s.lng;
    if (s.lng > maxLng) maxLng = s.lng;
  }
  return {
    latitude: (minLat + maxLat) / 2,
    longitude: (minLng + maxLng) / 2,
    latitudeDelta: Math.max((maxLat - minLat) * 1.5, 0.02),
    longitudeDelta: Math.max((maxLng - minLng) * 1.5, 0.02),
  };
}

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
        // Keep polling alive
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

function WebRealMap({ route, buses, selectedStop, onSelectStop }) {
  const iframeRef = useRef(null);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.onWebStopSelect = (stop) => {
        if (onSelectStop) onSelectStop(stop);
      };
      window.centerWebMapOnBus = () => {
        iframeRef.current?.contentWindow?.centerOnBus?.(buses, route);
      };
    }
  }, [onSelectStop, buses, route]);

  useEffect(() => {
    if (iframeRef.current?.contentWindow?.updateRouteData) {
      try {
        iframeRef.current.contentWindow.updateRouteData(route, buses, selectedStop?.id);
      } catch {}
    }
  }, [route, buses, selectedStop]);

  const onIframeLoad = () => {
    try {
      iframeRef.current?.contentWindow?.fitRoute?.(route);
      iframeRef.current?.contentWindow?.updateRouteData?.(route, buses, selectedStop?.id);
    } catch {}
  };

  return (
    <View style={styles.webRealMapContainer}>
      <iframe
        ref={iframeRef}
        src="/web-map.html"
        onLoad={onIframeLoad}
        style={{ width: '100%', height: '100%', border: 'none' }}
        title="Jadavpur Live Bus Map"
      />
    </View>
  );
}

export default function App() {
  // Auth state
  const [user, setUser] = useState(null);
  const [authLoaded, setAuthLoaded] = useState(false);
  const [authMode, setAuthMode] = useState('login'); // 'login' | 'register'
  const [identifier, setIdentifier] = useState('demo@jadavpur.in');
  const [password, setPassword] = useState('1234');
  const [fullName, setFullName] = useState('');
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState('');

  // App data state
  const [routes, setRoutes] = useState([]);
  const [loadingRoutes, setLoadingRoutes] = useState(true);
  const [routesError, setRoutesError] = useState(null);

  const [savedStopIds, setSavedStopIds] = useState(['JAD-8B']);
  const [storageLoaded, setStorageLoaded] = useState(false);

  const [fromStop, setFromStop] = useState('Jadavpur 8B');
  const [toStop, setToStop] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('ALL');
  const [homeArrivals, setHomeArrivals] = useState({});

  const [selectedRoute, setSelectedRoute] = useState(null);
  const [selectedStop, setSelectedStop] = useState(null);
  const [routeBuses, setRouteBuses] = useState([]);
  const [routeArrivals, setRouteArrivals] = useState({});
  const [crowdFeedback, setCrowdFeedback] = useState(null);
  const [surveyStep, setSurveyStep] = useState(0); // 0: accessibility, 1: seats, 2: on-time
  const [alertEnabled, setAlertEnabled] = useState(false);
  const [sharingPassengerGps, setSharingPassengerGps] = useState(false);
  const [passengerGpsStatus, setPassengerGpsStatus] = useState('');
  const [locatingNearest, setLocatingNearest] = useState(false);
  const passengerSessionRef = useRef(`pax-${Math.random().toString(36).slice(2, 8)}`);

  // Conductor Portal state (QR Attendance & Live Host)
  const [conductorMode, setConductorMode] = useState(false);
  const [conductorBuses, setConductorBuses] = useState([]);
  const [qrInput, setQrInput] = useState('BUS:E-1-1|ROUTE:E-1');
  const [activeShift, setActiveShift] = useState(null);
  const [conductorUseMockGps, setConductorUseMockGps] = useState(false);
  const [conductorGpsStatus, setConductorGpsStatus] = useState('');
  const [conductorStatusMsg, setConductorStatusMsg] = useState('');

  const mapRef = useRef(null);

  const loadInitialRoutes = useCallback(async () => {
    setLoadingRoutes(true);
    setRoutesError(null);
    try {
      const data = await fetchRoutes();
      setRoutes(Array.isArray(data) ? data : []);
    } catch (err) {
      setRoutesError(err?.message || 'Unable to reach backend');
    } finally {
      setLoadingRoutes(false);
    }
  }, []);

  useEffect(() => {
    loadInitialRoutes();
  }, [loadInitialRoutes]);

  // Restore saved user & saved stops
  useEffect(() => {
    let active = true;
    Promise.all([
      AsyncStorage.getItem(USER_STORAGE_KEY),
      AsyncStorage.getItem(STOPS_STORAGE_KEY),
    ])
      .then(([rawUser, rawStops]) => {
        if (!active) return;
        if (rawUser) {
          const parsedUser = JSON.parse(rawUser);
          if (parsedUser?.id) setUser(parsedUser);
        }
        if (rawStops) {
          const parsedStops = JSON.parse(rawStops);
          if (Array.isArray(parsedStops) && parsedStops.length > 0) setSavedStopIds(parsedStops);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) {
          setAuthLoaded(true);
          setStorageLoaded(true);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!storageLoaded) return;
    AsyncStorage.setItem(STOPS_STORAGE_KEY, JSON.stringify(savedStopIds)).catch(() => {});
  }, [savedStopIds, storageLoaded]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (selectedRoute) {
        setSelectedRoute(null);
        setSelectedStop(null);
        setRouteBuses([]);
        setRouteArrivals({});
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [selectedRoute]);

  const handleAuthSubmit = async () => {
    setAuthError('');
    if (!identifier.trim()) {
      setAuthError('Please enter your phone number or email.');
      return;
    }
    setAuthLoading(true);
    try {
      const res =
        authMode === 'register'
          ? await registerUser(identifier.trim(), password || '1234', fullName.trim() || identifier.trim(), 'passenger')
          : await loginUser(identifier.trim(), password || '1234', 'passenger');
      setUser(res.user);
      await AsyncStorage.setItem(USER_STORAGE_KEY, JSON.stringify(res.user));
    } catch (err) {
      setAuthError(err?.message || 'Sign in failed');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleDemoSignIn = async () => {
    setAuthError('');
    setAuthLoading(true);
    try {
      const res = await loginUser('demo@jadavpur.in', '1234', 'passenger', 'Ananya Sen');
      setUser(res.user);
      await AsyncStorage.setItem(USER_STORAGE_KEY, JSON.stringify(res.user));
    } catch (err) {
      setAuthError(err?.message || 'Could not sign in');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleSignOut = async () => {
    setUser(null);
    setSelectedRoute(null);
    await AsyncStorage.removeItem(USER_STORAGE_KEY);
  };

  const stopLookup = useMemo(() => {
    const map = {};
    for (const route of routes) {
      for (const stop of route.stops) {
        if (!map[stop.id]) map[stop.id] = { stop, routes: [] };
        map[stop.id].routes.push(route);
      }
    }
    return map;
  }, [routes]);

  const savedStops = useMemo(
    () => savedStopIds.map((id) => stopLookup[id]).filter(Boolean),
    [savedStopIds, stopLookup]
  );

  const filteredRoutes = useMemo(() => {
    const fromQ = fromStop.trim().toLowerCase();
    const toQ = toStop.trim().toLowerCase();
    return routes.filter((r) => {
      if (selectedCategory !== 'ALL' && r.category !== selectedCategory) return false;
      if (!fromQ && !toQ) return true;
      const matchesFrom =
        !fromQ ||
        r.id.toLowerCase().includes(fromQ) ||
        r.name.toLowerCase().includes(fromQ) ||
        r.stops.some((s) => s.name.toLowerCase().includes(fromQ));
      const matchesTo =
        !toQ ||
        r.id.toLowerCase().includes(toQ) ||
        r.name.toLowerCase().includes(toQ) ||
        r.stops.some((s) => s.name.toLowerCase().includes(toQ));
      return matchesFrom && matchesTo;
    });
  }, [routes, fromStop, toStop, selectedCategory]);

  const pollHomeArrivals = useCallback(async () => {
    const ids = savedStops.map((item) => item.stop.id);
    const [freshRoutes, data] = await Promise.all([
      fetchRoutes(),
      ids.length > 0 ? fetchArrivals(ids) : Promise.resolve({}),
    ]);
    if (Array.isArray(freshRoutes)) setRoutes(freshRoutes);
    if (ids.length > 0) setHomeArrivals(data || {});
  }, [savedStops]);

  usePoll(
    pollHomeArrivals,
    HOME_POLL_MS,
    Boolean(user) && !selectedRoute && !loadingRoutes && !routesError && storageLoaded,
    savedStopIds.join(',')
  );

  const pollRouteData = useCallback(async () => {
    if (!selectedRoute) return;
    const stopIds = selectedRoute.stops.map((s) => s.id);
    const [buses, arrivalsMap] = await Promise.all([
      fetchRouteBuses(selectedRoute.id),
      fetchArrivals(stopIds),
    ]);
    setRouteBuses(Array.isArray(buses) ? buses : []);
    setRouteArrivals(arrivalsMap || {});
  }, [selectedRoute]);

  usePoll(pollRouteData, ROUTE_POLL_MS, Boolean(user && selectedRoute), selectedRoute?.id || '');

  // Continuous Passenger Crowdsourced GPS watchPosition (with fallback)
  useEffect(() => {
    if (!selectedRoute || !sharingPassengerGps) {
      setPassengerGpsStatus('');
      return undefined;
    }

    const busId = `${selectedRoute.id}-1`;
    const fallbackStop = selectedStop || selectedRoute.stops?.[0];
    const fallback = fallbackStop
      ? { lat: fallbackStop.lat, lng: fallbackStop.lng }
      : { lat: 22.4988, lng: 88.3685 };

    let lastSent = 0;
    let watchId = null;
    let fallbackTimer = null;

    const sendCoords = (lat, lng, accuracy = null) => {
      const now = Date.now();
      if (now - lastSent < 3000) return;
      lastSent = now;
      setPassengerGpsStatus(accuracy ? `GPS Locked (±${Math.round(accuracy)}m)` : 'GPS Active (Stop Fallback)');
      sendPassengerTelemetry(busId, passengerSessionRef.current, lat, lng).catch(() => {});
    };

    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.geolocation) {
      setPassengerGpsStatus('Acquiring GPS...');
      watchId = navigator.geolocation.watchPosition(
        (pos) => sendCoords(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy),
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
  }, [selectedRoute, selectedStop, sharingPassengerGps]);

  const handleFindNearestStop = useCallback(() => {
    const allStops = Object.values(stopLookup).map((e) => e.stop);
    if (allStops.length === 0) return;
    setLocatingNearest(true);

    const pickNearest = (lat, lng) => {
      let best = allStops[0];
      let bestDist = Infinity;
      for (const s of allStops) {
        const d = haversineMeters(lat, lng, s.lat, s.lng);
        if (d < bestDist) {
          bestDist = d;
          best = s;
        }
      }
      setFromStop(best.name);
      setLocatingNearest(false);
    };

    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => pickNearest(pos.coords.latitude, pos.coords.longitude),
        () => pickNearest(22.4988, 88.3685),
        { enableHighAccuracy: true, timeout: 4000 }
      );
    } else {
      pickNearest(22.4988, 88.3685);
    }
  }, [stopLookup]);

  // Continuous Conductor GPS watchPosition when Live Device GPS is selected
  useEffect(() => {
    if (!activeShift || conductorUseMockGps) {
      setConductorGpsStatus(conductorUseMockGps ? 'Mock Route GPS (Auto-moving along stops)' : '');
      return undefined;
    }
    const route = routes.find((r) => r.id === activeShift.route_id);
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
      setConductorGpsStatus(
        accuracy
          ? `Live GPS Locked (±${Math.round(accuracy)}m) · ${lat.toFixed(4)}, ${lng.toFixed(4)}`
          : `GPS Active (${lat.toFixed(4)}, ${lng.toFixed(4)})`
      );
      sendDriverTelemetry(activeShift.bus_id, lat, lng, speedKmh, 'conductor').catch(() => {});
    };

    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.geolocation) {
      setConductorGpsStatus('Acquiring Conductor GPS...');
      watchId = navigator.geolocation.watchPosition(
        (pos) => sendCoords(pos.coords.latitude, pos.coords.longitude, pos.coords.speed, pos.coords.accuracy),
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
  }, [activeShift, conductorUseMockGps, routes]);

  const openConductorPortal = useCallback(async () => {
    setConductorMode(true);
    setConductorStatusMsg('');
    try {
      const list = await fetchConductorBuses();
      setConductorBuses(Array.isArray(list) ? list : []);
    } catch {
      setConductorStatusMsg('Could not load bus QR directory.');
    }
  }, []);

  const handleScanQr = useCallback(async (codeToScan, useMock = conductorUseMockGps) => {
    try {
      setConductorStatusMsg('Scanning QR & marking attendance...');
      const res = await scanConductorQr(codeToScan, user?.id || 'COND-8B-01', null, null, useMock);
      setActiveShift(res);
      setConductorStatusMsg(
        `Attendance marked for ${res.bus_id} (${res.route_name}) · ${useMock ? 'Mock Route GPS' : 'Live Device GPS'}`
      );
      const [list, updatedRoutes] = await Promise.all([fetchConductorBuses(), fetchRoutes()]);
      setConductorBuses(Array.isArray(list) ? list : []);
      if (Array.isArray(updatedRoutes)) setRoutes(updatedRoutes);
    } catch (err) {
      setConductorStatusMsg(err?.message || 'Invalid bus QR code');
    }
  }, [conductorUseMockGps, user]);

  const handleEndShift = useCallback(async () => {
    if (!activeShift) return;
    try {
      await endConductorShift(activeShift.bus_id);
      setConductorStatusMsg(`Shift ended for ${activeShift.bus_id}`);
      setActiveShift(null);
      const [list, updatedRoutes] = await Promise.all([fetchConductorBuses(), fetchRoutes()]);
      setConductorBuses(Array.isArray(list) ? list : []);
      if (Array.isArray(updatedRoutes)) setRoutes(updatedRoutes);
    } catch {}
  }, [activeShift]);

  const openRoute = (route, initialStop = null) => {
    setRouteBuses([]);
    setRouteArrivals({});
    setCrowdFeedback(null);
    setSharingPassengerGps(false);
    setSelectedStop(initialStop || route.stops[0] || null);
    setSelectedRoute(route);
  };

  const closeRoute = () => {
    setSelectedRoute(null);
    setSelectedStop(null);
    setRouteBuses([]);
    setRouteArrivals({});
    setSharingPassengerGps(false);
  };

  const toggleSaveStop = (stopId) => {
    if (!storageLoaded) return;
    setSavedStopIds((prev) =>
      prev.includes(stopId) ? prev.filter((id) => id !== stopId) : [...prev, stopId]
    );
  };

  const fitMapToRoute = useCallback(() => {
    if (!selectedRoute || !mapRef.current || selectedRoute.stops.length === 0) return;
    mapRef.current.fitToCoordinates(
      selectedRoute.stops.map((s) => ({ latitude: s.lat, longitude: s.lng })),
      { edgePadding: { top: 60, right: 40, bottom: 260, left: 40 }, animated: false }
    );
  }, [selectedRoute]);

  const content = (() => {
    // 1. Splash / Loading Screen
    if (!authLoaded || loadingRoutes) {
      return (
        <View style={styles.splashScreen}>
          <View style={styles.splashIconBox}>
            <Text style={{ fontSize: 38 }}>🚌</Text>
          </View>
          <Text style={styles.splashTitle}>Where is my bus</Text>
          <Text style={styles.splashSub}>Jadavpur 8B Live Transit</Text>
          <ActivityIndicator size="large" color="#FFFFFF" style={{ marginTop: 28 }} />
          <Text style={styles.splashLoadingText}>Loading routes & live GPS...</Text>
        </View>
      );
    }

    // 2. Backend Connection Error Screen
    if (routesError) {
      return (
        <View style={styles.errorContainer}>
          <Text style={styles.errorTitle}>Could not connect to server</Text>
          <Text style={styles.errorDetail}>{routesError}</Text>
          <Text style={styles.errorSub}>Backend URL: {API_URL}</Text>
          <Pressable style={styles.primaryBtn} onPress={loadInitialRoutes}>
            <Text style={styles.primaryBtnText}>Try again</Text>
          </Pressable>
        </View>
      );
    }

    // 3. Passenger Sign In / Sign Up Screen
    if (!user) {
      return (
        <ScrollView contentContainerStyle={styles.authContainer}>
          <View style={styles.authHeader}>
            <View style={styles.authLogoBadge}>
              <Text style={{ fontSize: 28 }}>🚌</Text>
            </View>
            <Text style={styles.authTitle}>Where is my bus</Text>
            <Text style={styles.authSubtitle}>
              Real-time Jadavpur 8B bus tracking & crowd arrivals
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
                  Sign in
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
                  Create account
                </Text>
              </Pressable>
            </View>

            {authMode === 'register' && (
              <View style={styles.inputGroup}>
                <Text style={styles.inputLabel}>Full name</Text>
                <TextInput
                  style={styles.authInput}
                  placeholder="e.g. Ananya Sen"
                  placeholderTextColor="#9CA3AF"
                  value={fullName}
                  onChangeText={setFullName}
                />
              </View>
            )}

            <View style={styles.inputGroup}>
              <Text style={styles.inputLabel}>Phone or email</Text>
              <TextInput
                style={styles.authInput}
                placeholder="e.g. 9830012345 or demo@jadavpur.in"
                placeholderTextColor="#9CA3AF"
                value={identifier}
                onChangeText={setIdentifier}
                autoCapitalize="none"
              />
            </View>

            <View style={styles.inputGroup}>
              <Text style={styles.inputLabel}>PIN / Password</Text>
              <TextInput
                style={styles.authInput}
                placeholder="Enter 4-digit PIN"
                placeholderTextColor="#9CA3AF"
                value={password}
                onChangeText={setPassword}
                secureTextEntry
              />
            </View>

            {authError ? <Text style={styles.authErrorText}>{authError}</Text> : null}

            <Pressable style={styles.primaryBtn} onPress={handleAuthSubmit} disabled={authLoading}>
              {authLoading ? (
                <ActivityIndicator color="#FFFFFF" />
              ) : (
                <Text style={styles.primaryBtnText}>
                  {authMode === 'register' ? 'Create account & continue' : 'Sign in'}
                </Text>
              )}
            </Pressable>

            <Pressable style={styles.demoBtn} onPress={handleDemoSignIn} disabled={authLoading}>
              <Text style={styles.demoBtnText}>Quick Demo Sign In (Ananya Sen)</Text>
            </Pressable>
          </View>
        </ScrollView>
      );
    }

    // 3b. Conductor Portal View (when toggled from header)
    if (conductorMode) {
      return (
        <View style={styles.homeContainer}>
          <View style={styles.glympseHeader}>
            <View style={styles.glympseHeaderTop}>
              <Pressable onPress={() => setConductorMode(false)} style={{ paddingVertical: 4, paddingRight: 10 }}>
                <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>← Back</Text>
              </Pressable>
              <View style={{ flex: 1 }}>
                <Text style={styles.glympseBrandLogo}>Conductor Portal</Text>
                <Text style={{ color: '#E9D5FF', fontSize: 12 }}>QR Attendance & Live Host</Text>
              </View>
            </View>
          </View>

          <ScrollView contentContainerStyle={styles.routesListContent}>
            {activeShift && (
              <View style={styles.activeShiftCard}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={{ color: '#065F46', fontSize: 11, fontWeight: '800' }}>● HOSTING LIVE</Text>
                  <Pressable onPress={handleEndShift} style={styles.endShiftBtn}>
                    <Text style={styles.endShiftBtnText}>End Shift</Text>
                  </Pressable>
                </View>
                <Text style={{ fontSize: 18, fontWeight: '800', color: COLORS.ink, marginTop: 6 }}>
                  Bus {activeShift.bus_id}
                </Text>
                <Text style={{ fontSize: 13, color: COLORS.muted, marginTop: 2 }}>
                  {activeShift.route_name}
                </Text>
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                  <Pressable
                    style={[styles.modeToggleBtn, conductorUseMockGps && styles.modeToggleBtnActive]}
                    onPress={() => {
                      setConductorUseMockGps(true);
                      handleScanQr(`BUS:${activeShift.bus_id}|ROUTE:${activeShift.route_id}`, true);
                    }}
                  >
                    <Text style={[styles.modeToggleText, conductorUseMockGps && { color: '#fff' }]}>
                      Mock Route GPS
                    </Text>
                  </Pressable>
                  <Pressable
                    style={[styles.modeToggleBtn, !conductorUseMockGps && styles.modeToggleBtnActive]}
                    onPress={() => {
                      setConductorUseMockGps(false);
                      handleScanQr(`BUS:${activeShift.bus_id}|ROUTE:${activeShift.route_id}`, false);
                    }}
                  >
                    <Text style={[styles.modeToggleText, !conductorUseMockGps && { color: '#fff' }]}>
                      Live Device GPS
                    </Text>
                  </Pressable>
                </View>
                <Text style={{ fontSize: 12, color: COLORS.green, fontWeight: '700', marginTop: 8 }}>
                  ● {conductorGpsStatus}
                </Text>
              </View>
            )}

            <View style={styles.pinnedStopCard}>
              <Text style={styles.sectionHeading}>Scan Bus QR Code</Text>
              <TextInput
                style={styles.authInput}
                value={qrInput}
                onChangeText={setQrInput}
                placeholder="BUS:E-1-1|ROUTE:E-1"
                placeholderTextColor="#9CA3AF"
              />
              <Pressable style={[styles.findBusesGreenBtn, { marginTop: 10 }]} onPress={() => handleScanQr(qrInput)}>
                <Text style={styles.findBusesGreenBtnText}>Scan & Mark Attendance</Text>
              </Pressable>
              {conductorStatusMsg ? (
                <Text style={{ marginTop: 8, fontSize: 12, fontWeight: '600', color: COLORS.royalViolet }}>
                  {conductorStatusMsg}
                </Text>
              ) : null}
            </View>

            <Text style={[styles.sectionHeading, { marginTop: 16 }]}>
              Jadavpur 8B Bus QR Directory ({conductorBuses.length})
            </Text>
            {conductorBuses.map((b) => (
              <View key={b.bus_id} style={styles.routeCardTransit}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.routeCardName}>Bus {b.bus_id}</Text>
                  <Text style={styles.routeCardMeta}>{b.route_name}</Text>
                  <Text style={{ fontSize: 11, color: COLORS.royalViolet, marginTop: 2 }}>{b.qr_code}</Text>
                </View>
                <Pressable
                  style={[styles.scanQrRowBtn, b.active_shift && styles.scanQrRowBtnActive]}
                  onPress={() => handleScanQr(b.qr_code)}
                >
                  <Text style={[styles.scanQrRowBtnText, b.active_shift && { color: '#fff' }]}>
                    {b.active_shift ? '✓ Active' : 'Scan QR'}
                  </Text>
                </Pressable>
              </View>
            ))}
          </ScrollView>
        </View>
      );
    }

    // 4. Route Live Map & Tracking Screen
    if (selectedRoute) {
      const isSaved = selectedStop ? savedStopIds.includes(selectedStop.id) : false;
      const selectedArrivals = selectedStop
        ? (routeArrivals[selectedStop.id] || [])
            .filter((a) => a.route_id === selectedRoute.id)
            .slice(0, 3)
        : [];
      const nextArrival = selectedArrivals.length > 0 ? selectedArrivals[0] : null;
      const etaObj = formatEta(nextArrival?.eta_sec);
      const arrivalClock = formatArrivalClock(nextArrival?.eta_sec);
      const primaryBus = routeBuses.find((b) => b.id === nextArrival?.bus) || routeBuses[0];
      const contributorsCount = primaryBus?.contributors || (primaryBus?.source === 'driver_gps' ? 1 : 0);
      const totalStops = Math.max(selectedRoute.stops.length, 1);
      const busProgressPct = primaryBus
        ? Math.min(92, Math.max(8, Math.round((((primaryBus.segment_index || 0) + (primaryBus.progress || 0)) / totalStops) * 100)))
        : 38;
      const activeSource = nextArrival?.source || routeBuses[0]?.source || 'schedule_sim';
      const sourceLabel =
        activeSource === 'driver_gps'
          ? '🟢 Conductor GPS'
          : activeSource === 'passenger_crowd'
            ? '🟠 Crowd GPS'
            : '🟣 Estimated';

      const stopIndex = selectedStop
        ? selectedRoute.stops.findIndex((s) => s.id === selectedStop.id)
        : 0;

      return (
        <View style={styles.routeScreen}>
          <View style={styles.mapArea}>
            {Platform.OS === 'web' ? (
              <WebRealMap
                route={selectedRoute}
                buses={routeBuses}
                selectedStop={selectedStop}
                onSelectStop={setSelectedStop}
              />
            ) : (
              <MapView
                ref={mapRef}
                style={styles.map}
                initialRegion={getRouteInitialRegion(selectedRoute.stops)}
                onMapReady={fitMapToRoute}
              >
                <Polyline
                  coordinates={selectedRoute.stops.map((s) => ({ latitude: s.lat, longitude: s.lng }))}
                  strokeColor={COLORS.royalViolet}
                  strokeWidth={5}
                />
                {selectedRoute.stops.map((stop) => (
                  <Marker
                    key={stop.id}
                    coordinate={{ latitude: stop.lat, longitude: stop.lng }}
                    title={stop.name}
                    pinColor={selectedStop?.id === stop.id ? COLORS.royalViolet : '#333'}
                    onPress={() => setSelectedStop(stop)}
                  />
                ))}
                {routeBuses.map((bus) => (
                  <Marker
                    key={bus.id}
                    coordinate={{ latitude: bus.lat, longitude: bus.lng }}
                    anchor={{ x: 0.5, y: 0.5 }}
                    tracksViewChanges={false}
                  >
                    <View style={styles.nativeBusPill}>
                      <Text style={styles.nativeBusPillText}>🚌 {bus.id}</Text>
                    </View>
                  </Marker>
                ))}
              </MapView>
            )}

            {/* Floating Top Header (Transit App Style) */}
            <View style={styles.topFloatingHeader}>
              <View style={styles.transitTopCapsule}>
                <View style={styles.transitSignalPill}>
                  <Text style={styles.transitSignalText}>
                    😎 {contributorsCount > 0 ? contributorsCount : 'Live'}
                  </Text>
                </View>
                <Text style={styles.pillSubTitle}>ARRIVAL AT</Text>
                <Text style={styles.pillTimeTitle}>{arrivalClock}</Text>
                <Text style={styles.pillEtaSmall}>({etaObj.text})</Text>
              </View>

              <View style={styles.topRightActions}>
                <Pressable style={styles.iconCircleBtn} onPress={closeRoute}>
                  <Text style={styles.iconCircleClose}>✕</Text>
                </Pressable>
                <Pressable
                  style={[styles.iconCircleBtn, alertEnabled && styles.iconCircleBtnActive]}
                  onPress={() => setAlertEnabled(!alertEnabled)}
                >
                  <Text style={[styles.iconCircleStar, alertEnabled && { color: '#fff' }]}>
                    {alertEnabled ? '🔔' : '🔕'}
                  </Text>
                </Pressable>
                <Pressable
                  style={styles.iconCircleBtn}
                  onPress={() => {
                    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.centerWebMapOnBus) {
                      window.centerWebMapOnBus();
                    } else {
                      fitMapToRoute();
                    }
                  }}
                >
                  <Text style={styles.iconCircleClose}>➤</Text>
                </Pressable>
                <Pressable
                  style={[styles.iconCircleBtn, isSaved && styles.iconCircleBtnActive]}
                  onPress={() => selectedStop && toggleSaveStop(selectedStop.id)}
                >
                  <Text style={[styles.iconCircleStar, isSaved && { color: '#fff' }]}>
                    {isSaved ? '★' : '☆'}
                  </Text>
                </Pressable>
              </View>
            </View>
          </View>

          {/* Bottom Drawer */}
          <View style={styles.transitBottomCard}>
            <View style={styles.transitMainHeader}>
              <Text style={styles.transitWaitText}>
                {stopIndex > 0 ? `${stopIndex} stops away` : `Wait for ${selectedRoute.id}`}
              </Text>
              <View style={styles.transitRouteBadge}>
                <Text style={styles.transitRouteBadgeText}>{selectedRoute.id}</Text>
              </View>
            </View>

            {/* Live Conductor GPS Progress Bar */}
            <View style={styles.progressTrackContainer}>
              <View style={[styles.progressBarActive, { width: `${busProgressPct}%` }]} />
              <View style={[styles.progressAvatarBubble, { left: `${Math.max(4, busProgressPct - 4)}%` }]}>
                <Text style={{ fontSize: 13 }}>😎</Text>
              </View>
            </View>

            <View style={styles.drawerStopRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.drawerStopName} numberOfLines={1}>
                  {selectedStop ? selectedStop.name : selectedRoute.stops[0]?.name}
                </Text>
                <Text style={styles.drawerStopSub}>
                  {selectedRoute.name} · {sourceLabel}
                </Text>
              </View>
              <View style={styles.liveEtaBubble}>
                <Text style={styles.liveEtaBubbleText}>{etaObj.text}</Text>
              </View>
            </View>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={styles.stopPillsScroll}
              contentContainerStyle={styles.stopPillsContent}
            >
              {selectedRoute.stops.map((s, idx) => {
                const active = selectedStop?.id === s.id;
                return (
                  <Pressable
                    key={s.id}
                    onPress={() => setSelectedStop(s)}
                    style={[styles.stopQuickPill, active && styles.stopQuickPillActive]}
                  >
                    <Text style={[styles.stopQuickPillText, active && styles.stopQuickPillTextActive]}>
                      {idx + 1}. {s.name}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            {selectedArrivals.length > 0 && (
              <View style={styles.nextBusesBox}>
                {selectedArrivals.map((arr) => {
                  const aEta = formatEta(arr.eta_sec);
                  const busObj = routeBuses.find((b) => b.id === arr.bus);
                  const srcTag =
                    arr.source === 'driver_gps'
                      ? '🟢 Conductor GPS'
                      : arr.source === 'passenger_crowd'
                        ? '🟠 Crowd GPS'
                        : '🟣 Est.';
                  return (
                    <View key={arr.bus} style={styles.nextBusRow}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.nextBusId}>
                          Bus {arr.bus} · {srcTag}
                        </Text>
                        <Text style={styles.nextBusMeta}>
                          {busObj
                            ? `📍 ${busObj.lat.toFixed(4)}, ${busObj.lng.toFixed(4)} → ${busObj.next_stop || 'En route'}${busObj.speed_kmh ? ` · ${busObj.speed_kmh} km/h` : ''}`
                            : 'Acquiring bus location...'}
                        </Text>
                      </View>
                      <Text style={[styles.nextBusEta, aEta.isDue && { color: COLORS.dueAccent }]}>
                        {aEta.text}
                      </Text>
                    </View>
                  );
                })}
              </View>
            )}

            <Pressable
              style={[styles.crowdBtn, sharingPassengerGps && styles.crowdBtnActive]}
              onPress={() => {
                const next = !sharingPassengerGps;
                setSharingPassengerGps(next);
                if (!next) {
                  stopPassengerTelemetry(`${selectedRoute.id}-1`, passengerSessionRef.current).catch(() => {});
                }
              }}
            >
              <Text style={[styles.crowdBtnText, sharingPassengerGps && { color: '#FFFFFF' }]}>
                {sharingPassengerGps
                  ? `✓ ${passengerGpsStatus || 'Sharing Crowd GPS'}`
                  : "+ I'm on this bus (Share Crowd GPS)"}
              </Text>
            </Pressable>

            {/* 3-Step Transit Micro-Survey (Accessibility -> Seats -> On-Time) */}
            <View style={styles.surveyBox}>
              <Text style={styles.surveyPromptText}>
                {surveyStep === 0
                  ? 'Is this bus stop wheelchair accessible?'
                  : surveyStep === 1
                    ? 'How many free seats are on this bus?'
                    : 'Did the bus arrive when you expected?'}
              </Text>
              <View style={styles.surveyCardsRow}>
                {(surveyStep === 0
                  ? [
                      { id: 'not_accessible', icon: '🚫', label: 'Not accessible' },
                      { id: 'unsure', icon: '❓', label: 'Not sure' },
                      { id: 'accessible', icon: '♿', label: 'Accessible' },
                    ]
                  : surveyStep === 1
                    ? [
                        { id: 'empty', icon: '🪑', label: 'Many seats' },
                        { id: 'standing', icon: '🧍', label: 'Standing only' },
                        { id: 'crowded', icon: '🐟', label: 'Very packed' },
                      ]
                    : [
                        { id: 'early', icon: '🏃', label: 'Early' },
                        { id: 'ontime', icon: '🎯', label: 'On time' },
                        { id: 'late', icon: '⌚', label: 'Late' },
                      ]
                ).map((item) => {
                  const isSelected = crowdFeedback === item.id;
                  return (
                    <Pressable
                      key={item.id}
                      style={[styles.surveyOptionCard, isSelected && styles.surveyOptionCardSelected]}
                      onPress={() => {
                        setCrowdFeedback(item.id);
                        sendCrowdReport(`${selectedRoute.id}-1`, item.id).catch(() => {});
                        setSurveyStep((prev) => (prev + 1) % 3);
                      }}
                    >
                      <Text style={styles.surveyOptionIcon}>{item.icon}</Text>
                      <Text style={[styles.surveyOptionLabel, isSelected && styles.surveyOptionLabelSelected]}>
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <View style={styles.surveyFooterRow}>
                <Pressable onPress={() => setSurveyStep((prev) => (prev + 2) % 3)} style={styles.surveyNavBtn}>
                  <Text style={styles.surveyNavBtnText}>BACK</Text>
                </Pressable>
                <Pressable onPress={() => setSurveyStep((prev) => (prev + 1) % 3)} style={styles.surveyNavBtn}>
                  <Text style={styles.surveyNavBtnText}>SKIP</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </View>
      );
    }

    // 5. Passenger Home Screen
    return (
      <View style={styles.homeContainer}>
        <View style={styles.glympseHeader}>
          <View style={styles.glympseHeaderTop}>
            <View>
              <Text style={styles.glympseBrandLogo}>Where is my bus</Text>
              <View style={styles.liveIndicatorBadge}>
                <View style={styles.livePulseDot} />
                <Text style={styles.liveIndicatorText}>Jadavpur 8B Live · {user.name}</Text>
              </View>
            </View>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <Pressable style={styles.conductorHeaderBtn} onPress={openConductorPortal}>
                <Text style={styles.signOutBtnText}>Conductor</Text>
              </Pressable>
              <Pressable style={styles.signOutBtn} onPress={handleSignOut}>
                <Text style={styles.signOutBtnText}>Sign out</Text>
              </Pressable>
            </View>
          </View>
        </View>

        <FlatList
          data={filteredRoutes}
          keyExtractor={(item) => item.id}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.routesListContent}
          ListHeaderComponent={
            <View>
              {/* From -> To Search Card */}
              <View style={styles.journeySearchCard}>
                <View style={styles.journeyInputsRow}>
                  <View style={styles.journeyTrackIcons}>
                    <View style={styles.circleOuter}>
                      <View style={styles.circleInner} />
                    </View>
                    <View style={styles.dottedTrackLine} />
                    <Text style={{ fontSize: 10, color: '#A78BFA' }}>▼</Text>
                    <View style={styles.circleOuter}>
                      <View style={styles.circleInner} />
                    </View>
                  </View>

                  <View style={styles.journeyFieldsCol}>
                    <View style={styles.journeyInputRow}>
                      <TextInput
                        style={styles.journeyInput}
                        placeholder="From Stop (e.g. Jadavpur 8B)"
                        placeholderTextColor="#9CA3AF"
                        value={fromStop}
                        onChangeText={setFromStop}
                      />
                      <Pressable onPress={handleFindNearestStop} style={styles.nearMeBtn}>
                        <Text style={styles.nearMeBtnText}>{locatingNearest ? '...' : '📍 Near'}</Text>
                      </Pressable>
                      {fromStop.length > 0 && (
                        <Pressable onPress={() => setFromStop('')} style={styles.clearFieldBtn}>
                          <Text style={styles.clearFieldText}>✕</Text>
                        </Pressable>
                      )}
                    </View>

                    <View style={styles.journeyDividerLine} />

                    <View style={styles.journeyInputRow}>
                      <TextInput
                        style={styles.journeyInput}
                        placeholder="To Destination (e.g. Howrah, Behala)"
                        placeholderTextColor="#9CA3AF"
                        value={toStop}
                        onChangeText={setToStop}
                      />
                      {toStop.length > 0 && (
                        <Pressable onPress={() => setToStop('')} style={styles.clearFieldBtn}>
                          <Text style={styles.clearFieldText}>✕</Text>
                        </Pressable>
                      )}
                    </View>
                  </View>

                  <Pressable
                    style={styles.swapButtonCircle}
                    onPress={() => {
                      const tmp = fromStop;
                      setFromStop(toStop);
                      setToStop(tmp);
                    }}
                  >
                    <Text style={styles.swapButtonIcon}>⇅</Text>
                  </Pressable>
                </View>

                <View style={styles.findBusesGreenBtn}>
                  <Text style={styles.findBusesGreenBtnText}>
                    Showing {filteredRoutes.length} matching Jadavpur buses
                  </Text>
                </View>
              </View>

              {/* Quick Destination Chips */}
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.destChipsBar}
                contentContainerStyle={styles.destChipsContent}
              >
                {['Howrah', 'Behala', 'Salt Lake', 'New Town', 'Esplanade', 'BBD Bagh', 'Garia'].map((dest) => {
                  const active = toStop.toLowerCase() === dest.toLowerCase();
                  return (
                    <Pressable
                      key={dest}
                      onPress={() => setToStop(active ? '' : dest)}
                      style={[styles.destChip, active && styles.destChipActive]}
                    >
                      <Text style={[styles.destChipText, active && styles.destChipTextActive]}>{dest}</Text>
                    </Pressable>
                  );
                })}
              </ScrollView>

              {/* Category Tabs */}
              <View style={styles.filterBar}>
                {[
                  { id: 'ALL', label: 'All' },
                  { id: 'WBTC', label: 'WBTC Govt' },
                  { id: 'Private', label: 'Private' },
                  { id: 'Minibus', label: 'Minibus' },
                ].map((cat) => {
                  const active = selectedCategory === cat.id;
                  return (
                    <Pressable
                      key={cat.id}
                      onPress={() => setSelectedCategory(cat.id)}
                      style={[styles.transitFilterTab, active && styles.transitFilterTabActive]}
                    >
                      <Text style={[styles.transitFilterTabText, active && styles.transitFilterTabTextActive]}>
                        {cat.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {/* Pinned Stops */}
              <Text style={styles.sectionHeading}>Your Pinned Stops</Text>
              <View style={styles.savedStopsGrid}>
                {savedStops.map((entry) => {
                  const arrivals = homeArrivals[entry.stop.id] || [];
                  const nextBus = arrivals.length > 0 ? arrivals[0] : null;
                  const eta = formatEta(nextBus?.eta_sec);
                  return (
                    <Pressable
                      key={entry.stop.id}
                      style={styles.pinnedStopCard}
                      onPress={() => openRoute(entry.routes[0], entry.stop)}
                    >
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Text style={styles.pinnedStopTitle}>{entry.stop.name}</Text>
                        <View style={styles.miniEtaTag}>
                          <Text style={styles.miniEtaTagText}>{eta.text}</Text>
                        </View>
                      </View>
                      <Text style={styles.pinnedStopSub}>
                        {entry.routes.length} buses serving: {entry.routes.map((r) => r.id).slice(0, 5).join(', ')}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Text style={styles.sectionHeading}>Active Jadavpur Routes ({filteredRoutes.length})</Text>
            </View>
          }
          renderItem={({ item }) => (
            <Pressable style={styles.routeCardTransit} onPress={() => openRoute(item)}>
              <View style={styles.routeCardLeft}>
                <View style={styles.transitBadgeNumber}>
                  <Text style={styles.transitBadgeNumberText}>{item.id}</Text>
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.routeCardName} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={styles.routeCardMeta}>
                    {item.category} · {item.bus_type} · {item.stops.length} stops
                  </Text>
                </View>
              </View>

              <View style={styles.routeCardRight}>
                <View style={styles.liveDotWrap}>
                  <View style={[styles.greenDot, !item.live_buses && { backgroundColor: COLORS.accentViolet }]} />
                  <Text style={[styles.liveBusesCount, !item.live_buses && { color: COLORS.accentViolet }]}>
                    {item.live_buses > 0 ? `${item.live_buses} live` : `${item.buses} est.`}
                  </Text>
                </View>
                <Text style={styles.cardArrow}>›</Text>
              </View>
            </Pressable>
          )}
        />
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

  // Splash Screen
  splashScreen: {
    flex: 1,
    backgroundColor: COLORS.royalViolet,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  splashIconBox: {
    width: 84,
    height: 84,
    borderRadius: 24,
    backgroundColor: 'rgba(255,255,255,0.18)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 18,
  },
  splashTitle: { fontSize: 28, fontWeight: '900', color: '#FFFFFF' },
  splashSub: { fontSize: 14, color: '#E9D5FF', marginTop: 4, fontWeight: '600' },
  splashLoadingText: { fontSize: 13, color: '#E9D5FF', marginTop: 12 },

  // Error Screen
  errorContainer: { flex: 1, justifyContent: 'center', padding: 24 },
  errorTitle: { fontSize: 20, fontWeight: '800', color: COLORS.ink, marginBottom: 8 },
  errorDetail: { fontSize: 14, color: COLORS.dueAccent, marginBottom: 6 },
  errorSub: { fontSize: 12, color: COLORS.muted, marginBottom: 18 },

  // Auth / Sign In Screen
  authContainer: { flexGrow: 1, justifyContent: 'center', padding: 20, backgroundColor: COLORS.paper },
  authHeader: { alignItems: 'center', marginBottom: 22 },
  authLogoBadge: {
    width: 64,
    height: 64,
    borderRadius: 20,
    backgroundColor: COLORS.royalViolet,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  authTitle: { fontSize: 26, fontWeight: '900', color: COLORS.ink },
  authSubtitle: { fontSize: 13, color: COLORS.muted, textAlign: 'center', marginTop: 4 },
  authCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 18,
    borderWidth: 1,
    borderColor: COLORS.divider,
  },
  authTabs: {
    flexDirection: 'row',
    backgroundColor: COLORS.royalVioletSoft,
    borderRadius: 10,
    padding: 4,
    marginBottom: 16,
  },
  authTab: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 8 },
  authTabActive: { backgroundColor: COLORS.royalViolet },
  authTabText: { fontSize: 13, fontWeight: '700', color: COLORS.muted },
  authTabTextActive: { color: '#FFFFFF' },
  inputGroup: { marginBottom: 12 },
  inputLabel: { fontSize: 12, fontWeight: '700', color: COLORS.ink, marginBottom: 5 },
  authInput: {
    backgroundColor: COLORS.paper,
    borderWidth: 1,
    borderColor: COLORS.divider,
    borderRadius: 10,
    paddingHorizontal: 12,
    height: 44,
    fontSize: 14,
    color: COLORS.ink,
  },
  authErrorText: { fontSize: 12, color: COLORS.dueAccent, fontWeight: '600', marginBottom: 10 },
  primaryBtn: {
    backgroundColor: COLORS.royalViolet,
    borderRadius: 12,
    height: 46,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
  primaryBtnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '800' },
  demoBtn: {
    marginTop: 10,
    height: 42,
    borderRadius: 10,
    backgroundColor: COLORS.royalVioletSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  demoBtnText: { color: COLORS.royalViolet, fontSize: 13, fontWeight: '700' },

  // Header
  glympseHeader: {
    backgroundColor: COLORS.royalViolet,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 14,
  },
  glympseHeaderTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  glympseBrandLogo: { fontSize: 22, fontWeight: '900', color: '#FFFFFF' },
  liveIndicatorBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255,255,255,0.2)',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 12,
    alignSelf: 'flex-start',
    gap: 6,
    marginTop: 4,
  },
  livePulseDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#4ADE80' },
  liveIndicatorText: { fontSize: 11, fontWeight: '700', color: '#FFFFFF' },
  signOutBtn: {
    backgroundColor: 'rgba(255,255,255,0.2)',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  conductorHeaderBtn: {
    backgroundColor: 'rgba(16,185,129,0.35)',
    borderWidth: 1,
    borderColor: '#6EE7B7',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  signOutBtnText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  activeShiftCard: { backgroundColor: '#ECFDF5', borderWidth: 1.5, borderColor: '#10B981', borderRadius: 14, padding: 14, marginBottom: 14 },
  endShiftBtn: { backgroundColor: '#EF4444', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 5 },
  endShiftBtnText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  modeToggleBtn: { flex: 1, backgroundColor: '#FFFFFF', borderRadius: 8, paddingVertical: 8, alignItems: 'center', borderWidth: 1, borderColor: COLORS.divider },
  modeToggleBtnActive: { backgroundColor: COLORS.green, borderColor: COLORS.green },
  modeToggleText: { fontSize: 11, fontWeight: '700', color: COLORS.ink },
  scanQrRowBtn: { backgroundColor: COLORS.royalVioletSoft, borderWidth: 1, borderColor: COLORS.royalViolet, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  scanQrRowBtnActive: { backgroundColor: COLORS.green, borderColor: COLORS.green },
  scanQrRowBtnText: { fontSize: 12, fontWeight: '700', color: COLORS.royalViolet },

  // Home content
  homeContainer: { flex: 1, backgroundColor: COLORS.paper },
  routesListContent: { padding: 14, paddingBottom: 30 },
  journeySearchCard: {
    backgroundColor: '#1E1B2E',
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: '#373052',
    marginBottom: 10,
  },
  journeyInputsRow: { flexDirection: 'row', alignItems: 'center', position: 'relative', marginBottom: 12 },
  journeyTrackIcons: { width: 22, alignItems: 'center', justifyContent: 'space-between', height: 74, marginRight: 10 },
  circleOuter: { width: 12, height: 12, borderRadius: 6, borderWidth: 2, borderColor: '#A78BFA', alignItems: 'center', justifyContent: 'center' },
  circleInner: { width: 4, height: 4, borderRadius: 2, backgroundColor: '#A78BFA' },
  dottedTrackLine: { width: 1.5, flex: 1, backgroundColor: '#6B7280', marginVertical: 2 },
  journeyFieldsCol: { flex: 1, paddingRight: 40 },
  journeyInputRow: { flexDirection: 'row', alignItems: 'center', height: 36 },
  journeyInput: { flex: 1, color: '#FFFFFF', fontSize: 14, fontWeight: '600' },
  clearFieldBtn: { padding: 6 },
  clearFieldText: { color: '#9CA3AF', fontSize: 13, fontWeight: '700' },
  nearMeBtn: {
    backgroundColor: 'rgba(167,139,250,0.2)',
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 3,
    marginRight: 4,
  },
  nearMeBtnText: { color: '#DDD6FE', fontSize: 11, fontWeight: '700' },
  journeyDividerLine: { height: 1, backgroundColor: '#373052', marginVertical: 3 },
  swapButtonCircle: {
    position: 'absolute',
    right: 0,
    top: 18,
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#2A2440',
    borderWidth: 1.5,
    borderColor: '#4C3F70',
    alignItems: 'center',
    justifyContent: 'center',
  },
  swapButtonIcon: { fontSize: 16, color: '#22C55E', fontWeight: '900' },
  findBusesGreenBtn: {
    backgroundColor: '#16A34A',
    borderRadius: 10,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  findBusesGreenBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },

  destChipsBar: { marginBottom: 10 },
  destChipsContent: { gap: 6, paddingVertical: 2 },
  destChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: COLORS.divider,
  },
  destChipActive: { backgroundColor: COLORS.royalViolet, borderColor: COLORS.royalViolet },
  destChipText: { fontSize: 12, fontWeight: '600', color: COLORS.ink },
  destChipTextActive: { color: '#FFFFFF' },

  filterBar: { flexDirection: 'row', gap: 6, marginBottom: 14 },
  transitFilterTab: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 18, backgroundColor: COLORS.royalVioletSoft },
  transitFilterTabActive: { backgroundColor: COLORS.royalViolet },
  transitFilterTabText: { fontSize: 12, fontWeight: '700', color: COLORS.muted },
  transitFilterTabTextActive: { color: '#FFFFFF' },

  sectionHeading: { fontSize: 12, fontWeight: '800', color: COLORS.muted, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 8 },
  savedStopsGrid: { gap: 8, marginBottom: 14 },
  pinnedStopCard: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 12, borderWidth: 1, borderColor: COLORS.divider },
  pinnedStopTitle: { fontSize: 15, fontWeight: '800', color: COLORS.ink },
  pinnedStopSub: { fontSize: 12, color: COLORS.muted, marginTop: 3 },
  miniEtaTag: { backgroundColor: COLORS.royalVioletSoft, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8 },
  miniEtaTagText: { fontSize: 13, fontWeight: '800', color: COLORS.royalViolet },

  routeCardTransit: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#FFFFFF',
    padding: 12,
    borderRadius: 12,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: COLORS.divider,
  },
  routeCardLeft: { flexDirection: 'row', alignItems: 'center', flex: 1, gap: 10 },
  transitBadgeNumber: { backgroundColor: COLORS.royalViolet, borderRadius: 8, minWidth: 44, height: 34, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  transitBadgeNumberText: { color: '#FFFFFF', fontSize: 14, fontWeight: '800' },
  routeCardName: { fontSize: 14, fontWeight: '700', color: COLORS.ink },
  routeCardMeta: { fontSize: 11, color: COLORS.muted, marginTop: 2 },
  routeCardRight: { alignItems: 'flex-end', gap: 2 },
  liveDotWrap: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  greenDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: COLORS.green },
  liveBusesCount: { fontSize: 11, fontWeight: '700', color: COLORS.green },
  cardArrow: { fontSize: 16, color: COLORS.muted },

  // Map Screen
  routeScreen: { flex: 1 },
  mapArea: { flex: 1, position: 'relative' },
  webRealMapContainer: { width: '100%', height: '100%' },
  map: { width: '100%', height: '100%' },
  nativeBusPill: { backgroundColor: COLORS.royalViolet, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12, borderWidth: 2, borderColor: '#fff' },
  nativeBusPillText: { color: '#fff', fontSize: 11, fontWeight: '800' },

  topFloatingHeader: {
    position: 'absolute',
    top: 12,
    left: 12,
    right: 12,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    zIndex: 10,
  },
  transitTopCapsule: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    paddingHorizontal: 14,
    paddingTop: 18,
    paddingBottom: 10,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: COLORS.divider,
    position: 'relative',
    marginTop: 10,
    minWidth: 132,
  },
  transitSignalPill: {
    position: 'absolute',
    top: -12,
    backgroundColor: COLORS.royalViolet,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderWidth: 2,
    borderColor: '#FFFFFF',
  },
  transitSignalText: { color: '#FFFFFF', fontSize: 11, fontWeight: '800' },
  pillEtaSmall: { fontSize: 11, fontWeight: '700', color: COLORS.muted, marginTop: 1 },
  progressTrackContainer: {
    height: 8,
    backgroundColor: COLORS.royalVioletSoft,
    borderRadius: 4,
    position: 'relative',
    marginBottom: 12,
    justifyContent: 'center',
  },
  progressBarActive: {
    height: 8,
    backgroundColor: COLORS.royalViolet,
    borderRadius: 4,
  },
  progressAvatarBubble: {
    position: 'absolute',
    top: -9,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: '#FFFFFF',
    borderWidth: 2,
    borderColor: COLORS.royalViolet,
    alignItems: 'center',
    justifyContent: 'center',
  },
  surveyBox: { marginTop: 2 },
  surveyPromptText: { fontSize: 12, fontWeight: '700', color: COLORS.ink, textAlign: 'center', marginBottom: 8 },
  surveyFooterRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 },
  surveyNavBtn: { backgroundColor: COLORS.royalVioletSoft, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 4 },
  surveyNavBtnText: { fontSize: 10, fontWeight: '800', color: COLORS.royalViolet },
  transitTopPill: {
    backgroundColor: '#FFFFFF',
    borderRadius: 22,
    paddingHorizontal: 12,
    paddingVertical: 7,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    borderColor: COLORS.divider,
  },
  pillAvatar: { width: 30, height: 30, borderRadius: 15, backgroundColor: COLORS.royalViolet, alignItems: 'center', justifyContent: 'center', position: 'relative' },
  pillAvatarSignal: { position: 'absolute', top: -2, right: -2, width: 8, height: 8, borderRadius: 4, backgroundColor: COLORS.green, borderWidth: 1.5, borderColor: '#fff' },
  pillSubTitle: { fontSize: 9, fontWeight: '800', color: COLORS.muted },
  pillTimeTitle: { fontSize: 16, fontWeight: '900', color: COLORS.royalViolet },
  topRightActions: { gap: 8 },
  iconCircleBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: COLORS.divider },
  iconCircleBtnActive: { backgroundColor: COLORS.royalViolet, borderColor: COLORS.royalViolet },
  iconCircleClose: { fontSize: 14, fontWeight: '800', color: COLORS.ink },
  iconCircleStar: { fontSize: 17, color: COLORS.royalViolet },

  transitBottomCard: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 16,
    borderTopWidth: 1,
    borderColor: COLORS.divider,
  },
  transitMainHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  transitWaitText: { fontSize: 19, fontWeight: '900', color: COLORS.ink },
  transitRouteBadge: { backgroundColor: COLORS.royalViolet, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 3 },
  transitRouteBadgeText: { color: '#FFFFFF', fontSize: 14, fontWeight: '900' },

  drawerStopRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingBottom: 10, borderBottomWidth: 1, borderColor: COLORS.divider, marginBottom: 10 },
  drawerStopName: { fontSize: 15, fontWeight: '800', color: COLORS.ink },
  drawerStopSub: { fontSize: 11, color: COLORS.muted, marginTop: 2 },
  liveEtaBubble: { backgroundColor: COLORS.royalViolet, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 5 },
  liveEtaBubbleText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },

  stopPillsScroll: { maxHeight: 34, marginBottom: 10 },
  stopPillsContent: { gap: 6, alignItems: 'center' },
  stopQuickPill: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 12, backgroundColor: COLORS.paper, borderWidth: 1, borderColor: COLORS.divider },
  stopQuickPillActive: { backgroundColor: COLORS.royalViolet, borderColor: COLORS.royalViolet },
  stopQuickPillText: { fontSize: 11, fontWeight: '700', color: COLORS.ink },
  stopQuickPillTextActive: { color: '#FFFFFF' },

  nextBusesBox: { backgroundColor: COLORS.paper, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 6, marginBottom: 10, borderWidth: 1, borderColor: COLORS.divider, gap: 4 },
  nextBusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 2 },
  nextBusId: { fontSize: 12, fontWeight: '800', color: COLORS.ink },
  nextBusMeta: { fontSize: 11, color: COLORS.muted, marginTop: 1 },
  nextBusEta: { fontSize: 13, fontWeight: '800', color: COLORS.royalViolet, marginLeft: 8 },

  crowdBtn: {
    backgroundColor: COLORS.royalVioletSoft,
    borderRadius: 10,
    paddingVertical: 9,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: COLORS.royalVioletMuted,
    marginBottom: 10,
  },
  crowdBtnActive: { backgroundColor: COLORS.royalViolet, borderColor: COLORS.royalViolet },
  crowdBtnText: { fontSize: 12, fontWeight: '700', color: COLORS.royalViolet },

  surveyCardsRow: { flexDirection: 'row', gap: 8 },
  surveyOptionCard: { flex: 1, backgroundColor: COLORS.paper, borderRadius: 10, paddingVertical: 8, alignItems: 'center', borderWidth: 1, borderColor: COLORS.divider },
  surveyOptionCardSelected: { borderColor: COLORS.royalViolet, backgroundColor: COLORS.royalVioletSoft },
  surveyOptionIcon: { fontSize: 16, marginBottom: 2 },
  surveyOptionLabel: { fontSize: 11, fontWeight: '700', color: COLORS.ink },
  surveyOptionLabelSelected: { color: COLORS.royalViolet },
});
