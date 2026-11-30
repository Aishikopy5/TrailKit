import { Platform } from 'react-native';

// On web (browser preview on the same computer), requests go to /api/* which
// the Metro dev server proxies to localhost:8000. This avoids cross-origin issues.
// On a physical phone via Expo Go, use your computer's local Wi-Fi IP directly.
// Replace 10.188.103.187 with your actual IP if it changes.
export const API_URL =
  Platform.OS === 'web'
    ? '/api'
    : 'http://10.188.103.187:8000';
