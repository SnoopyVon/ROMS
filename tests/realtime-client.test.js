const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const apiConfigSource = fs.readFileSync(
  path.join(__dirname, '..', 'frontend', 'api-config.js'),
  'utf8'
);
const realtimeClientSource = fs.readFileSync(
  path.join(__dirname, '..', 'frontend', 'realtime-client.js'),
  'utf8'
);
const staffHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function loadApiConfig({ hostname, origin, configuredUrl = '', metaUrl = '' }) {
  const window = {
    location: { hostname, origin },
    ROMS_API_BASE_URL: configuredUrl,
    document: {
      querySelector(selector) {
        assert.equal(selector, 'meta[name="roms-api-base-url"]');
        return { content: metaUrl };
      }
    }
  };
  vm.runInNewContext(apiConfigSource, { window });
  return window.ROMS_API_BASE_URL;
}

test('local API configuration targets the Node development server', () => {
  assert.equal(loadApiConfig({
    hostname: 'localhost',
    origin: 'http://localhost:5501'
  }), 'http://127.0.0.1:3000');
});

test('production API configuration uses the deployment-provided backend origin', () => {
  assert.equal(loadApiConfig({
    hostname: 'roms.example',
    origin: 'https://roms.example',
    metaUrl: 'https://api.roms.example/'
  }), 'https://api.roms.example');
});

test('production API configuration does not silently fall back to the frontend origin', () => {
  assert.equal(loadApiConfig({
    hostname: 'roms.example',
    origin: 'https://roms.example'
  }), '');
});

test('staff page loads API configuration before the Socket.IO client', () => {
  const apiConfigIndex = staffHtml.indexOf('frontend/api-config.js');
  const realtimeClientIndex = staffHtml.indexOf('frontend/realtime-client.js');
  assert.notEqual(apiConfigIndex, -1);
  assert.notEqual(realtimeClientIndex, -1);
  assert.ok(apiConfigIndex < realtimeClientIndex);
});

test('Socket.IO connects only to the configured backend URL', async () => {
  const connections = [];
  const socket = { on() {}, disconnect() {} };
  const window = {
    ROMS_API_BASE_URL: 'https://api.roms.example/',
    location: { origin: 'https://roms.example' },
    io(url, options) {
      connections.push({ url, options });
      return socket;
    },
    supabaseClient: {
      auth: {
        getSession: () => Promise.resolve({
          data: { session: { access_token: 'test-access-token' } }
        }),
        onAuthStateChange() {}
      }
    },
    dispatchEvent() {}
  };

  vm.runInNewContext(realtimeClientSource, {
    window,
    console: { error() {}, warn() {} }
  });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(connections.length, 1);
  assert.equal(connections[0].url, 'https://api.roms.example');
  assert.equal(connections[0].options.auth.token, 'test-access-token');
});

test('Socket.IO can reconnect with the current Supabase session on a role change', async () => {
  const connections = [];
  let disconnectCount = 0;
  const window = {
    ROMS_API_BASE_URL: 'https://api.roms.example',
    location: { origin: 'https://roms.example' },
    io(url, options) {
      const socket = {
        on() {},
        disconnect() { disconnectCount += 1; }
      };
      connections.push({ url, options, socket });
      return socket;
    },
    supabaseClient: {
      auth: {
        getSession: () => Promise.resolve({
          data: { session: { access_token: 'current-access-token' } }
        }),
        onAuthStateChange() {}
      }
    },
    dispatchEvent() {}
  };

  vm.runInNewContext(realtimeClientSource, {
    window,
    console: { error() {}, warn() {} }
  });
  await new Promise(resolve => setImmediate(resolve));
  window.romsRealtime.refreshAuthentication();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(connections.length, 2);
  assert.equal(disconnectCount, 1);
  assert.equal(connections[1].options.auth.token, 'current-access-token');
});

test('Socket.IO does not connect to the frontend origin when backend configuration is missing', async () => {
  let connectionAttempted = false;
  let configurationError;
  const window = {
    location: { origin: 'https://roms.example' },
    io() {
      connectionAttempted = true;
      return { on() {}, disconnect() {} };
    },
    supabaseClient: {
      auth: {
        getSession: () => Promise.resolve({
          data: { session: { access_token: 'test-access-token' } }
        }),
        onAuthStateChange() {}
      }
    },
    dispatchEvent() {}
  };

  vm.runInNewContext(realtimeClientSource, {
    window,
    console: {
      error(message) { configurationError = message; },
      warn() {}
    }
  });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(connectionAttempted, false);
  assert.equal(configurationError, 'Socket.IO backend URL is not configured.');
});
