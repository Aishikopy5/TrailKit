# Where is my bus

A lightweight, battery-friendly bus tracker built with Expo (React Native) and a stateless FastAPI backend.

## Project layout

- `backend/` — Stateless FastAPI bus simulator (`main.py`, `routes.json`, `requirements.txt`)
- `bus-app/` — Expo React Native app (`App.js`, `api.js`, `config.js`)

## Quick start

### 1. Run the backend

From the `backend/` folder:

```bash
cd backend
python -m venv .venv
# Windows PowerShell:
.venv\Scripts\Activate.ps1
# macOS / Linux:
# source .venv/bin/activate

pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000
```

> [!NOTE]
> `backend/routes.json` contains placeholder coordinates in a small demo area for two sample routes (`101` and `202`). Replace them with your own local bus stops when ready.

### 2. Run the mobile app

If you are setting up the Expo folder from scratch, the commands used are:

```bash
npx create-expo-app@latest bus-app --template blank
cd bus-app
npx expo install react-native-maps @react-native-async-storage/async-storage
```

Since `bus-app/` is already included in this repository, install dependencies inside `bus-app/` if needed:

```bash
cd bus-app
npm install
npx expo install react-native-maps @react-native-async-storage/async-storage
```

Set your computer's local network IP (not `localhost`) in `bus-app/config.js`:

```js
export const API_URL = 'http://192.168.1.42:8000';
```

To find your local Wi-Fi IP:
- **Windows:** run `ipconfig` and look for the IPv4 Address under your Wi-Fi adapter.
- **macOS:** run `ipconfig getifaddr en0`.
- **Linux:** run `hostname -I`.

Make sure your phone and computer are on the same Wi-Fi network, then start Expo:

```bash
npx expo start
```

Scan the QR code in your terminal with **Expo Go** (Android) or the **Camera** app (iOS, which opens Expo Go).

## Backend API

- `GET /routes` — Returns all routes and their stops.
- `GET /routes/{route_id}/buses` — Returns `[{id, lat, lng}]` for the route, or `404` if unknown.
- `GET /arrivals?stops=id1,id2` — Returns `{stop_id: [{bus, eta_sec}]}` sorted soonest first (unknown stop ids return `[]`).

## Swapping in real GPS later

All simulated bus positions and ETAs come from a single stateless function, `bus_distance()` in `backend/main.py`. Replace `bus_distance()` with a projection of your live GPS coordinates onto the route loop, and both map markers and stop ETAs will use real vehicle locations.
