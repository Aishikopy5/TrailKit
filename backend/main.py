import json
import math
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

DATA_PATH = Path(__file__).with_name("routes.json")
EARTH_RADIUS_M = 6_371_000.0


def haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Return great-circle distance in meters between two lat/lng points."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(math.sqrt(a))


def load_routes() -> tuple[float, list[dict], dict[str, dict], dict[str, list[tuple[dict, float]]]]:
    """Load routes.json and precompute closed-loop segment geometry and stop offsets.
    Note: multiple routes can share the same stop (e.g. JAD-8B), so stop indexing maps
    stop_id to a list of (route, stop_distance_offset) tuples.
    """
    raw = json.loads(DATA_PATH.read_text(encoding="utf-8"))
    speed_mps = float(raw["speed_mps"])
    routes = raw["routes"]

    routes_by_id: dict[str, dict] = {}
    stops_index: dict[str, list[tuple[dict, float]]] = {}

    for route in routes:
        stops = route["stops"]
        segments = []
        cumulative = 0.0
        stop_offsets = []

        for i, stop in enumerate(stops):
            nxt = stops[(i + 1) % len(stops)]
            seg_len = haversine_m(stop["lat"], stop["lng"], nxt["lat"], nxt["lng"])
            stop_offsets.append(cumulative)
            segments.append((cumulative, seg_len, stop, nxt))
            cumulative += seg_len

        prepared = {
            "id": route["id"],
            "name": route["name"],
            "category": route.get("category", "WBTC"),
            "bus_type": route.get("bus_type", "Non-AC"),
            "buses": int(route["buses"]),
            "stops_at_8b": route.get("stops_at_8b", True),
            "stops": stops,
            "segments": segments,
            "loop_length": cumulative,
        }
        routes_by_id[route["id"]] = prepared
        for stop, offset in zip(stops, stop_offsets):
            sid = stop["id"]
            if sid not in stops_index:
                stops_index[sid] = []
            stops_index[sid].append((prepared, offset))

    return speed_mps, routes, routes_by_id, stops_index


SPEED_MPS, PUBLIC_ROUTES, ROUTES_BY_ID, STOPS_INDEX = load_routes()

LIVE_TTL_SEC = 60.0
MAX_OFF_ROUTE_M = 800.0

# In-memory telemetry stores for Driver/Conductor GPS & Passenger Crowdsourcing fallback
DRIVER_TELEMETRY: dict[str, dict] = {}
PASSENGER_TELEMETRY: dict[str, dict[str, dict]] = {}
CROWD_REPORTS: dict[str, dict] = {}
CONDUCTOR_SHIFTS: dict[str, dict] = {}


class ConductorScanIn(BaseModel):
    qr_code: str
    conductor_id: str = "COND-8B-01"
    lat: float | None = None
    lng: float | None = None
    use_mock_gps: bool = True


class DriverTelemetryIn(BaseModel):
    bus_id: str
    lat: float
    lng: float
    speed_kmh: float | None = None
    role: str = "driver"


class PassengerTelemetryIn(BaseModel):
    bus_id: str
    session_id: str
    lat: float
    lng: float


class CrowdReportIn(BaseModel):
    bus_id: str
    crowd_level: str


class AuthIn(BaseModel):
    identifier: str  # phone, email, or conductor ID
    password: str = "1234"
    name: str | None = None
    role: str = "passenger"  # "passenger" | "conductor"


USERS_DB: dict[str, dict] = {
    "conductor:COND-8B-01": {"id": "COND-8B-01", "name": "Ramesh Das", "role": "conductor", "password": "1234"},
    "conductor:COND-8B-02": {"id": "COND-8B-02", "name": "Subhash Roy", "role": "conductor", "password": "1234"},
    "passenger:demo@jadavpur.in": {"id": "PAX-01", "name": "Ananya Sen", "role": "passenger", "password": "1234"},
}


def project_to_route_distance(route: dict, lat: float, lng: float) -> tuple[float, float]:
    """Project (lat, lng) onto the closest point along the route's closed-loop segments.
    Returns (distance_along_loop_m, perpendicular_error_m).
    """
    best_dist_along = 0.0
    best_err_m = float("inf")

    for seg_start, seg_len, start_stop, end_stop in route["segments"]:
        if seg_len <= 0:
            t = 0.0
        else:
            dlat = end_stop["lat"] - start_stop["lat"]
            dlng = end_stop["lng"] - start_stop["lng"]
            denom = dlat * dlat + dlng * dlng
            t = ((lat - start_stop["lat"]) * dlat + (lng - start_stop["lng"]) * dlng) / denom if denom > 0 else 0.0
            t = max(0.0, min(1.0, t))

        proj_lat = start_stop["lat"] + t * (end_stop["lat"] - start_stop["lat"])
        proj_lng = start_stop["lng"] + t * (end_stop["lng"] - start_stop["lng"])
        err_m = haversine_m(lat, lng, proj_lat, proj_lng)
        if err_m < best_err_m:
            best_err_m = err_m
            best_dist_along = seg_start + t * seg_len

    return best_dist_along, best_err_m


def resolve_bus_state(route: dict, bus_index: int, now: float) -> dict:
    """Resolve bus position using priority:
    1. Driver / Conductor GPS (if fresh <= 60s)
    2. Passenger Crowdsourced GPS fallback (if Driver GPS missing/stale)
    3. Stateless schedule simulator (if no live GPS is available)
    """
    bus_id = f"{route['id']}-{bus_index + 1}"

    # 1. Driver / Conductor GPS
    drv = DRIVER_TELEMETRY.get(bus_id)
    if drv:
        age = now - drv["updated_at"]
        if age <= LIVE_TTL_SEC:
            dist, _ = project_to_route_distance(route, drv["lat"], drv["lng"])
            return {
                "bus_id": bus_id,
                "dist": dist,
                "lat": round(drv["lat"], 6),
                "lng": round(drv["lng"], 6),
                "source": "driver_gps",
                "status": "live" if age < 15 else "delayed",
                "confidence": "high",
                "last_updated_sec": round(age),
                "contributors": 1,
                "speed_kmh": drv.get("speed_kmh") or round(SPEED_MPS * 3.6, 1),
            }

    # 1b. Active Conductor Shift using MVP mock route movement
    shift = CONDUCTOR_SHIFTS.get(bus_id)
    if shift and shift.get("active"):
        dist = bus_distance(route, bus_index, now)
        lat, lng, _, _, _ = interpolate_position(route, dist)
        return {
            "bus_id": bus_id,
            "dist": dist,
            "lat": lat,
            "lng": lng,
            "source": "driver_gps",
            "status": "live",
            "confidence": "high",
            "last_updated_sec": 0,
            "contributors": 1,
            "speed_kmh": round(SPEED_MPS * 3.6, 1),
        }

    # 2. Passenger Crowdsourced GPS fallback
    pax_sessions = PASSENGER_TELEMETRY.get(bus_id, {})
    valid_dists = []
    min_age = float("inf")
    for sess in pax_sessions.values():
        age = now - sess["updated_at"]
        if age <= LIVE_TTL_SEC:
            dist, err_m = project_to_route_distance(route, sess["lat"], sess["lng"])
            if err_m <= MAX_OFF_ROUTE_M:
                valid_dists.append(dist)
                min_age = min(min_age, age)

    if valid_dists:
        avg_dist = sum(valid_dists) / len(valid_dists)
        lat, lng, _, _, _ = interpolate_position(route, avg_dist)
        return {
            "bus_id": bus_id,
            "dist": avg_dist,
            "lat": lat,
            "lng": lng,
            "source": "passenger_crowd",
            "status": "live" if min_age < 15 else "delayed",
            "confidence": "medium",
            "last_updated_sec": round(min_age),
            "contributors": len(valid_dists),
            "speed_kmh": round(SPEED_MPS * 3.6, 1),
        }

    # 3. Schedule / Simulator fallback
    dist = bus_distance(route, bus_index, now)
    lat, lng, _, _, _ = interpolate_position(route, dist)
    return {
        "bus_id": bus_id,
        "dist": dist,
        "lat": lat,
        "lng": lng,
        "source": "schedule_sim",
        "status": "estimated",
        "confidence": "estimated",
        "last_updated_sec": 0,
        "contributors": 0,
        "speed_kmh": round(SPEED_MPS * 3.6, 1),
    }

app = FastAPI(title="Jadavpur 8B Live Bus Tracker API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def bus_distance(route: dict, bus_index: int, now: float) -> float:
    """Return a bus's current distance (meters) along the closed route loop.

    Replace ONLY this function with real GPS projection onto the route loop
    when integrating live vehicle telemetry.
    """
    loop_length = route["loop_length"]
    start_offset = bus_index * (loop_length / route["buses"])
    return (start_offset + now * SPEED_MPS) % loop_length


def interpolate_position(route: dict, distance: float) -> tuple[float, float, int, float, str]:
    """Interpolate (lat, lng, segment_index, progress, next_stop_name) along the loop."""
    for idx, (seg_start, seg_len, start_stop, end_stop) in enumerate(route["segments"]):
        if distance <= seg_start + seg_len or seg_len == 0:
            t = (distance - seg_start) / seg_len if seg_len > 0 else 0.0
            lat = start_stop["lat"] + t * (end_stop["lat"] - start_stop["lat"])
            lng = start_stop["lng"] + t * (end_stop["lng"] - start_stop["lng"])
            return round(lat, 6), round(lng, 6), idx, round(t, 3), end_stop["name"]
    first = route["stops"][0]
    return first["lat"], first["lng"], 0, 0.0, first["name"]


@app.get("/routes")
def get_routes():
    """Return all routes with category, type, stop details, and live hosted count."""
    now = time.time()
    clean_routes = []
    for r in PUBLIC_ROUTES:
        live_count = 0
        for i in range(int(r["buses"])):
            bus_id = f"{r['id']}-{i + 1}"
            drv = DRIVER_TELEMETRY.get(bus_id)
            shift = CONDUCTOR_SHIFTS.get(bus_id)
            pax = PASSENGER_TELEMETRY.get(bus_id, {})
            has_drv = bool(drv and (now - drv["updated_at"]) <= LIVE_TTL_SEC)
            has_shift = bool(shift and shift.get("active"))
            has_pax = any((now - s["updated_at"]) <= LIVE_TTL_SEC for s in pax.values())
            if has_drv or has_shift or has_pax:
                live_count += 1

        clean_routes.append({
            "id": r["id"],
            "name": r["name"],
            "category": r.get("category", "WBTC"),
            "bus_type": r.get("bus_type", "Non-AC"),
            "buses": r["buses"],
            "live_buses": live_count,
            "stops_at_8b": r.get("stops_at_8b", True),
            "stops": r["stops"],
        })
    return clean_routes


@app.get("/routes/{route_id}/buses")
def get_route_buses(route_id: str):
    """Return live bus positions using Driver GPS -> Passenger Crowd -> Schedule fallback."""
    route = ROUTES_BY_ID.get(route_id)
    if not route:
        raise HTTPException(status_code=404, detail="Route not found")

    now = time.time()
    buses = []
    for i in range(route["buses"]):
        state = resolve_bus_state(route, i, now)
        _, _, seg_idx, progress, next_stop = interpolate_position(route, state["dist"])
        crowd = CROWD_REPORTS.get(state["bus_id"])
        crowd_level = crowd["crowd_level"] if crowd and (now - crowd["updated_at"]) <= 900 else None
        buses.append({
            "id": state["bus_id"],
            "route_id": route["id"],
            "category": route["category"],
            "bus_type": route["bus_type"],
            "lat": state["lat"],
            "lng": state["lng"],
            "segment_index": seg_idx,
            "progress": progress,
            "next_stop": next_stop,
            "speed_kmh": state["speed_kmh"],
            "status": state["status"],
            "source": state["source"],
            "confidence": state["confidence"],
            "contributors": state["contributors"],
            "last_updated_sec": state["last_updated_sec"],
            "crowd_level": crowd_level,
        })
    return buses


@app.get("/arrivals")
def get_arrivals(stops: str = Query(default="")):
    """Return next arrivals for queried stops using Driver GPS -> Crowd -> Schedule."""
    stop_ids = [s.strip() for s in stops.split(",") if s.strip()]
    now = time.time()
    result = {}

    for stop_id in stop_ids:
        entries = STOPS_INDEX.get(stop_id, [])
        arrivals = []
        for route, stop_dist in entries:
            loop_length = route["loop_length"]
            for i in range(route["buses"]):
                state = resolve_bus_state(route, i, now)
                remaining_m = (stop_dist - state["dist"]) % loop_length
                eta_sec = round(remaining_m / SPEED_MPS)
                arrivals.append({
                    "bus": state["bus_id"],
                    "route_id": route["id"],
                    "route_name": route["name"],
                    "category": route["category"],
                    "bus_type": route["bus_type"],
                    "eta_sec": eta_sec,
                    "source": state["source"],
                    "status": state["status"],
                })

        arrivals.sort(key=lambda item: item["eta_sec"])
        result[stop_id] = arrivals

    return result


@app.post("/api/tracking/driver")
def post_driver_telemetry(payload: DriverTelemetryIn):
    """Receive live GPS telemetry from a bus Driver or Conductor."""
    DRIVER_TELEMETRY[payload.bus_id] = {
        "lat": payload.lat,
        "lng": payload.lng,
        "speed_kmh": payload.speed_kmh,
        "role": payload.role,
        "updated_at": time.time(),
    }
    return {"ok": True, "bus_id": payload.bus_id, "source": "driver_gps"}


@app.delete("/api/tracking/driver/{bus_id}")
def delete_driver_telemetry(bus_id: str):
    """Stop Driver/Conductor GPS (triggers automatic Passenger Crowd fallback)."""
    DRIVER_TELEMETRY.pop(bus_id, None)
    return {"ok": True, "bus_id": bus_id, "fallback": "passenger_crowd_or_schedule"}


@app.post("/api/tracking/passenger")
def post_passenger_telemetry(payload: PassengerTelemetryIn):
    """Receive consenting passenger GPS for crowdsourced fallback tracking."""
    if payload.bus_id not in PASSENGER_TELEMETRY:
        PASSENGER_TELEMETRY[payload.bus_id] = {}
    PASSENGER_TELEMETRY[payload.bus_id][payload.session_id] = {
        "lat": payload.lat,
        "lng": payload.lng,
        "updated_at": time.time(),
    }
    return {"ok": True, "bus_id": payload.bus_id, "source": "passenger_crowd"}


@app.delete("/api/tracking/passenger/{bus_id}/{session_id}")
def delete_passenger_telemetry(bus_id: str, session_id: str):
    """Stop passenger crowdsourced GPS session."""
    if bus_id in PASSENGER_TELEMETRY:
        PASSENGER_TELEMETRY[bus_id].pop(session_id, None)
    return {"ok": True, "bus_id": bus_id}


@app.post("/api/reports/crowd")
def post_crowd_report(payload: CrowdReportIn):
    """Record passenger-reported bus occupancy level."""
    CROWD_REPORTS[payload.bus_id] = {
        "crowd_level": payload.crowd_level,
        "updated_at": time.time(),
    }
    return {"ok": True, "bus_id": payload.bus_id, "crowd_level": payload.crowd_level}


@app.get("/api/conductor/buses")
def get_conductor_buses():
    """List all buses with their QR code payload and conductor attendance status."""
    items = []
    for route in PUBLIC_ROUTES:
        for i in range(int(route["buses"])):
            bus_id = f"{route['id']}-{i + 1}"
            shift = CONDUCTOR_SHIFTS.get(bus_id)
            items.append({
                "bus_id": bus_id,
                "route_id": route["id"],
                "route_name": route["name"],
                "category": route.get("category", "WBTC"),
                "bus_type": route.get("bus_type", "Non-AC"),
                "qr_code": f"BUS:{bus_id}|ROUTE:{route['id']}",
                "active_shift": bool(shift and shift.get("active")),
                "conductor_id": shift.get("conductor_id") if shift else None,
                "started_at": shift.get("started_at") if shift else None,
            })
    return items


@app.post("/api/conductor/scan-qr")
def conductor_scan_qr(payload: ConductorScanIn):
    """Scan a bus QR code to mark conductor attendance and enable live host GPS."""
    raw = payload.qr_code.strip()
    bus_id = raw
    if "BUS:" in raw:
        for part in raw.split("|"):
            if part.startswith("BUS:"):
                bus_id = part.replace("BUS:", "", 1).strip()
                break

    route_id = bus_id.rsplit("-", 1)[0] if "-" in bus_id else ""
    route = ROUTES_BY_ID.get(route_id)
    if not route:
        raise HTTPException(status_code=404, detail=f"Unknown bus QR code: {raw}")

    now = time.time()
    CONDUCTOR_SHIFTS[bus_id] = {
        "conductor_id": payload.conductor_id,
        "started_at": now,
        "active": True,
        "use_mock_gps": payload.use_mock_gps,
    }

    if not payload.use_mock_gps and payload.lat is not None and payload.lng is not None:
        DRIVER_TELEMETRY[bus_id] = {
            "lat": payload.lat,
            "lng": payload.lng,
            "speed_kmh": round(SPEED_MPS * 3.6, 1),
            "role": "conductor",
            "updated_at": now,
        }
    else:
        DRIVER_TELEMETRY.pop(bus_id, None)

    return {
        "ok": True,
        "attendance": "marked",
        "bus_id": bus_id,
        "route_id": route["id"],
        "route_name": route["name"],
        "stops": route["stops"],
        "conductor_id": payload.conductor_id,
        "started_at": now,
    }


@app.post("/api/conductor/end-shift/{bus_id}")
def conductor_end_shift(bus_id: str):
    """End conductor attendance shift and stop host GPS."""
    CONDUCTOR_SHIFTS.pop(bus_id, None)
    DRIVER_TELEMETRY.pop(bus_id, None)
    return {"ok": True, "bus_id": bus_id, "attendance": "ended"}


@app.post("/api/auth/register")
def auth_register(payload: AuthIn):
    """Register a passenger or conductor account."""
    ident = payload.identifier.strip()
    if not ident:
        raise HTTPException(status_code=400, detail="Identifier is required")
    key = f"{payload.role}:{ident}"
    user = {
        "id": ident if payload.role == "conductor" else f"PAX-{abs(hash(ident)) % 10000}",
        "identifier": ident,
        "name": (payload.name or ident).strip(),
        "role": payload.role,
        "password": payload.password,
    }
    USERS_DB[key] = user
    return {"ok": True, "user": {"id": user["id"], "name": user["name"], "role": user["role"], "identifier": ident}}


@app.post("/api/auth/login")
def auth_login(payload: AuthIn):
    """Sign in as a passenger or conductor."""
    ident = payload.identifier.strip()
    if not ident:
        raise HTTPException(status_code=400, detail="Please enter your ID, phone, or email")
    key = f"{payload.role}:{ident}"
    existing = USERS_DB.get(key)
    if existing:
        if existing["password"] != payload.password:
            raise HTTPException(status_code=401, detail="Invalid password / PIN")
        return {
            "ok": True,
            "user": {"id": existing["id"], "name": existing["name"], "role": existing["role"], "identifier": ident},
        }
    # Auto-create for smooth MVP onboarding when signing in with a new phone/email
    user = {
        "id": ident if payload.role == "conductor" else f"PAX-{abs(hash(ident)) % 10000}",
        "identifier": ident,
        "name": (payload.name or ident).strip(),
        "role": payload.role,
        "password": payload.password,
    }
    USERS_DB[key] = user
    return {"ok": True, "user": {"id": user["id"], "name": user["name"], "role": user["role"], "identifier": ident}}
