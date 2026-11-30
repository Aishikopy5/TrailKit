// metro.config.js
// 1. Redirects react-native-maps to a no-op stub on web.
// 2. Proxies /api/* requests to the FastAPI backend on localhost:8000
//    so the browser sees everything from the same origin (port 8081).
const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');
const http = require('http');

const config = getDefaultConfig(__dirname);

// --- Web stub for react-native-maps ---
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (platform === 'web' && moduleName === 'react-native-maps') {
    return {
      filePath: path.resolve(__dirname, 'maps-stub.web.js'),
      type: 'sourceFile',
    };
  }
  return context.resolveRequest(context, moduleName, platform);
};

// --- API proxy middleware: /api/* → localhost:8000/* ---
config.server = config.server || {};
config.server.enhanceMiddleware = (middleware) => {
  return (req, res, next) => {
    if (req.url.startsWith('/api/') || req.url === '/api') {
      const apiPath = req.url.slice(4) || '/'; // strip /api prefix
      const options = {
        hostname: 'localhost',
        port: 8000,
        path: apiPath,
        method: req.method,
        headers: { ...req.headers, host: 'localhost:8000' },
      };
      const proxyReq = http.request(options, (proxyRes) => {
        res.writeHead(proxyRes.statusCode, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
      });
      proxyReq.on('error', () => {
        res.writeHead(502);
        res.end(JSON.stringify({ error: 'Backend unavailable on localhost:8000' }));
      });
      req.pipe(proxyReq, { end: true });
    } else {
      middleware(req, res, next);
    }
  };
};

module.exports = config;
