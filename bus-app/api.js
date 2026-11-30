import { API_URL } from './config';

const REQUEST_TIMEOUT_MS = 6000;

async function requestJson(path, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${API_URL}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Server returned ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error('Request timed out after 6 seconds');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function fetchRoutes() {
  return requestJson('/routes');
}

export function fetchRouteBuses(routeId) {
  return requestJson(`/routes/${encodeURIComponent(routeId)}/buses`);
}

export function fetchArrivals(stopIds) {
  if (!stopIds || stopIds.length === 0) {
    return Promise.resolve({});
  }
  const query = stopIds.map((id) => encodeURIComponent(id)).join(',');
  return requestJson(`/arrivals?stops=${query}`);
}

export function sendDriverTelemetry(busId, lat, lng, speedKmh = 24, role = 'driver') {
  return requestJson('/api/tracking/driver', {
    method: 'POST',
    body: JSON.stringify({ bus_id: busId, lat, lng, speed_kmh: speedKmh, role }),
  });
}

export function stopDriverTelemetry(busId) {
  return requestJson(`/api/tracking/driver/${encodeURIComponent(busId)}`, {
    method: 'DELETE',
  });
}

export function sendPassengerTelemetry(busId, sessionId, lat, lng) {
  return requestJson('/api/tracking/passenger', {
    method: 'POST',
    body: JSON.stringify({ bus_id: busId, session_id: sessionId, lat, lng }),
  });
}

export function stopPassengerTelemetry(busId, sessionId) {
  return requestJson(
    `/api/tracking/passenger/${encodeURIComponent(busId)}/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' }
  );
}

export function sendCrowdReport(busId, crowdLevel) {
  return requestJson('/api/reports/crowd', {
    method: 'POST',
    body: JSON.stringify({ bus_id: busId, crowd_level: crowdLevel }),
  });
}

export function fetchConductorBuses() {
  return requestJson('/api/conductor/buses');
}

export function scanConductorQr(qrCode, conductorId = 'COND-8B-01', lat = null, lng = null, useMockGps = true) {
  return requestJson('/api/conductor/scan-qr', {
    method: 'POST',
    body: JSON.stringify({
      qr_code: qrCode,
      conductor_id: conductorId,
      lat,
      lng,
      use_mock_gps: useMockGps,
    }),
  });
}

export function endConductorShift(busId) {
  return requestJson(`/api/conductor/end-shift/${encodeURIComponent(busId)}`, {
    method: 'POST',
  });
}

export function loginUser(identifier, password, role = 'passenger', name = null) {
  return requestJson('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ identifier, password, role, name }),
  });
}

export function registerUser(identifier, password, name, role = 'passenger') {
  return requestJson('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ identifier, password, name, role }),
  });
}
