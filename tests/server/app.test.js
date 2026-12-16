const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { io: connectSocket } = require('socket.io-client');
const { createApp, createTurnstileVerifier } = require('../../server/app');
const {
  BUSINESS_EVENT_ROLES,
  broadcastRealtimeEvent,
  createRealtimeServer,
  EVENT_ROOMS,
  ROLE_ROOMS,
  sanitizeEventPayload
} = require('../../server/realtime');

const validPayload = {
  name: 'Test Guest',
  email: 'guest@example.com',
  phone: '09171234567',
  date: '2027-01-15',
  time: '18:00',
  adults: 2,
  seniorPwdCount: 0,
  children: 1,
  guests: 3,
  packageChargeItemId: 'package-1',
  packageUnitPrice: 999,
  occasion: 'Birthday',
  preference: 'Window table',
  request: 'No peanuts',
  website: '',
  turnstileToken: 'test-turnstile-token'
};

function createTestApp(options = {}) {
  return createApp({
    turnstileVerifier: async token => token === validPayload.turnstileToken
      ? { verified: true }
      : { verified: false, status: 403, error: 'Captcha verification failed.' },
    ...options
  });
}

async function withServer(app, callback) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
}

async function postReservation(baseUrl, payload, headers = {}) {
  return fetch(`${baseUrl}/api/reservations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload)
  });
}

test('reservation endpoint maps the request to the existing Supabase RPC', async () => {
  let rpcCall;
  let clientIp;
  let realtimePayload;
  const app = createTestApp({
    allowedOrigins: ['http://localhost:5501'],
    onReservationCreated(payload) {
      realtimePayload = payload;
    },
    reservationClientFactory(ip) {
      clientIp = ip;
      return {
        async rpc(name, args) {
          rpcCall = { name, args };
          return { data: 'RSV-ABC123', error: null };
        }
      };
    }
  });

  await withServer(app, async baseUrl => {
    const response = await postReservation(baseUrl, validPayload, {
      origin: 'http://localhost:5501',
      'x-forwarded-for': '203.0.113.9'
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5501');
    assert.deepEqual(await response.json(), { reference: 'RSV-ABC123' });
  });

  assert.equal(rpcCall.name, 'public_create_reservation');
  assert.deepEqual(realtimePayload, { reference: 'RSV-ABC123' });
  assert.deepEqual(rpcCall.args.payload, {
    name: 'Test Guest',
    email: 'guest@example.com',
    phone: '09171234567',
    reservation_date: '2027-01-15',
    reservation_time: '18:00',
    guests: 3,
    adults: 2,
    senior_pwd_count: 0,
    children: 1,
    package_charge_item_id: 'package-1',
    package_unit_price: 999,
    occasion: 'Birthday',
    preference: 'Window table',
    request: 'No peanuts',
    website: ''
  });
  assert.ok(clientIp.includes('127.0.0.1') || clientIp === '::1');
  assert.notEqual(clientIp, '203.0.113.9');
});

test('reservation endpoint rejects malformed requests without calling Supabase', async () => {
  let rpcCalled = false;
  const app = createTestApp({
    reservationClientFactory() {
      return {
        async rpc() {
          rpcCalled = true;
          return { data: 'unexpected', error: null };
        }
      };
    }
  });

  await withServer(app, async baseUrl => {
    const response = await postReservation(baseUrl, { ...validPayload, adults: 'two' });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.success, false);
    assert.equal(body.code, 'VALIDATION_ERROR');
    assert.match(body.error, /guest count/i);
  });

  assert.equal(rpcCalled, false);
});

test('reservation endpoint rejects Turnstile failures before calling Supabase', async () => {
  let rpcCalled = false;
  const app = createTestApp({
    turnstileVerifier: async () => ({
      verified: false,
      status: 403,
      error: 'Captcha verification failed.'
    }),
    reservationClientFactory() {
      return {
        async rpc() {
          rpcCalled = true;
          return { data: 'unexpected', error: null };
        }
      };
    }
  });

  await withServer(app, async baseUrl => {
    const response = await postReservation(baseUrl, validPayload);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'TURNSTILE_VERIFICATION_FAILED',
      error: 'Captcha verification failed.'
    });
  });

  assert.equal(rpcCalled, false);
});

test('reservation endpoint accepts only verified Turnstile tokens before calling Supabase', async () => {
  let rpcCalls = 0;
  const siteverifyTokens = [];
  const app = createApp({
    reservationClientFactory: () => ({
      async rpc() {
        rpcCalls += 1;
        return { data: 'RSV-VALID', error: null };
      }
    }),
    turnstileVerifier: createTurnstileVerifier({
      secretKey: 'server-only-test-secret',
      fetchImpl: async (url, options) => {
        const token = options.body.get('response');
        siteverifyTokens.push(token);
        return {
          ok: true,
          json: async () => token === 'valid-token'
            ? { success: true }
            : {
              success: false,
              'error-codes': token === 'expired-token'
                ? ['timeout-or-duplicate']
                : ['invalid-input-response']
            }
        };
      }
    })
  });

  await withServer(app, async baseUrl => {
    const missingPayload = { ...validPayload };
    delete missingPayload.turnstileToken;
    const missingResponse = await postReservation(baseUrl, missingPayload);
    assert.equal(missingResponse.status, 400);

    const invalidResponse = await postReservation(baseUrl, {
      ...validPayload,
      turnstileToken: 'invalid-token'
    });
    assert.equal(invalidResponse.status, 403);

    const expiredResponse = await postReservation(baseUrl, {
      ...validPayload,
      turnstileToken: 'expired-token'
    });
    assert.equal(expiredResponse.status, 403);

    const validResponse = await postReservation(baseUrl, {
      ...validPayload,
      turnstileToken: 'valid-token'
    });
    assert.equal(validResponse.status, 201);
    assert.deepEqual(await validResponse.json(), { reference: 'RSV-VALID' });
  });

  assert.deepEqual(siteverifyTokens, ['invalid-token', 'expired-token', 'valid-token']);
  assert.equal(rpcCalls, 1);
});

test('reservation endpoint fails closed when Turnstile is not configured', async () => {
  let rpcCalled = false;
  const app = createTestApp({
    turnstileVerifier: createTurnstileVerifier({
      secretKey: '',
      fetchImpl: async () => {
        throw new Error('Siteverify must not be called without a secret.');
      }
    }),
    reservationClientFactory() {
      return {
        async rpc() {
          rpcCalled = true;
          return { data: 'unexpected', error: null };
        }
      };
    }
  });

  await withServer(app, async baseUrl => {
    const response = await postReservation(baseUrl, validPayload);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'TURNSTILE_VERIFICATION_FAILED',
      error: 'Turnstile verification is not configured.'
    });
  });

  assert.equal(rpcCalled, false);
});

test('Turnstile verifier sends the token and requester IP to Cloudflare using its server secret', async () => {
  let verificationRequest;
  const verifyTurnstile = createTurnstileVerifier({
    secretKey: 'server-only-test-secret',
    fetchImpl: async (url, options) => {
      verificationRequest = { url, options };
      return { ok: true, json: async () => ({ success: true }) };
    }
  });

  assert.deepEqual(
    await verifyTurnstile('test-turnstile-token', '198.51.100.10'),
    { verified: true }
  );
  assert.equal(
    verificationRequest.url,
    'https://challenges.cloudflare.com/turnstile/v0/siteverify'
  );
  assert.equal(verificationRequest.options.method, 'POST');
  assert.equal(verificationRequest.options.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(verificationRequest.options.body.get('secret'), 'server-only-test-secret');
  assert.equal(verificationRequest.options.body.get('response'), 'test-turnstile-token');
  assert.equal(verificationRequest.options.body.get('remoteip'), '198.51.100.10');
});

test('Turnstile verifier rejects missing tokens and unsuccessful Siteverify responses', async () => {
  let fetchCalls = 0;
  const verifyTurnstile = createTurnstileVerifier({
    secretKey: 'server-only-test-secret',
    fetchImpl: async () => {
      fetchCalls += 1;
      return { ok: true, json: async () => ({ success: false }) };
    }
  });

  assert.deepEqual(await verifyTurnstile('', '127.0.0.1'), {
    verified: false,
    status: 400,
    error: 'A Turnstile token is required.'
  });
  assert.equal(fetchCalls, 0);
  assert.deepEqual(await verifyTurnstile('rejected-token', '127.0.0.1'), {
    verified: false,
    status: 403,
    error: 'Captcha verification failed.'
  });
  assert.equal(fetchCalls, 1);
});

test('reservation endpoint returns database validation errors to the form', async () => {
  const app = createTestApp({
    reservationClientFactory: () => ({
      async rpc() {
        return { data: null, error: { code: 'P0001', message: 'A valid phone number is required' } };
      }
    })
  });

  await withServer(app, async baseUrl => {
    const response = await postReservation(baseUrl, validPayload);
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'VALIDATION_ERROR',
      error: 'A valid phone number is required'
    });
  });
});

test('reservation endpoint hides unexpected Supabase errors', async () => {
  const app = createTestApp({
    reservationClientFactory: () => ({
      async rpc() {
        return { data: null, error: { code: '08006', message: 'internal connection details' } };
      }
    })
  });

  await withServer(app, async baseUrl => {
    const response = await postReservation(baseUrl, validPayload);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'UPSTREAM_SERVICE_ERROR',
      error: 'The reservation service is temporarily unavailable. Please try again.'
    });
  });
});

test('reservation endpoint sends a trusted client IP to the Supabase RPC', async () => {
  let supabaseRequest;
  const supabaseServer = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      supabaseRequest = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
      };
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify('RSV-SUPABASE'));
    });
  });
  supabaseServer.listen(0, '127.0.0.1');
  await once(supabaseServer, 'listening');
  const supabaseAddress = supabaseServer.address();
  const app = createTestApp({
    supabaseUrl: `http://127.0.0.1:${supabaseAddress.port}`,
    supabaseServiceRoleKey: 'test-service-role-key'
  });

  try {
    await withServer(app, async baseUrl => {
      const response = await postReservation(baseUrl, validPayload, {
        'x-forwarded-for': '203.0.113.9'
      });
      assert.equal(response.status, 201);
      assert.deepEqual(await response.json(), { reference: 'RSV-SUPABASE' });
    });
  } finally {
    await new Promise((resolve, reject) => {
      supabaseServer.close(error => error ? reject(error) : resolve());
    });
  }

  assert.equal(supabaseRequest.method, 'POST');
  assert.equal(supabaseRequest.url, '/rest/v1/rpc/public_create_reservation');
  assert.ok(supabaseRequest.headers['x-forwarded-for'].includes('127.0.0.1'));
  assert.notEqual(supabaseRequest.headers['x-forwarded-for'], '203.0.113.9');
  assert.equal(supabaseRequest.headers.apikey, 'test-service-role-key');
  assert.equal(supabaseRequest.body.payload.reservation_date, validPayload.date);
});

test('health endpoint reports that the API is available', async () => {
  const app = createApp({
    reservationClientFactory: () => ({
      async rpc() {
        return { data: 'unused', error: null };
      }
    })
  });

  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/api/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  });
});

test('turnstile endpoint refuses verification when the secret is not configured', async () => {
  delete process.env.TURNSTILE_SECRET_KEY;
  const app = createApp({
    reservationClientFactory: () => ({
      async rpc() {
        return { data: 'unused', error: null };
      }
    })
  });

  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/api/verify-turnstile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'test-token' })
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'TURNSTILE_VERIFICATION_FAILED',
      error: 'Turnstile verification is not configured.'
    });
  });
});

test('turnstile endpoint rate-limits requests before verifying tokens', async () => {
  let verificationCalls = 0;
  const app = createTestApp({
    turnstileVerifier: async () => {
      verificationCalls += 1;
      return { verified: true };
    },
    reservationClientFactory: () => ({
      async rpc() {
        return { data: 'unused', error: null };
      }
    })
  });

  await withServer(app, async baseUrl => {
    let response;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      response = await fetch(`${baseUrl}/api/verify-turnstile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'test-token' })
      });
      assert.equal(response.status, 200);
    }

    response = await fetch(`${baseUrl}/api/verify-turnstile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'test-token' })
    });
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'RATE_LIMIT_EXCEEDED',
      error: 'Too many Turnstile verification requests. Please try again later.'
    });
  });

  assert.equal(verificationCalls, 10);
});

test('malformed JSON receives the standardized API error response', async () => {
  const app = createTestApp({
    reservationClientFactory: () => ({
      async rpc() {
        throw new Error('Malformed JSON must not reach Supabase.');
      }
    })
  });

  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/api/reservations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name":'
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'MALFORMED_JSON',
      error: 'Request body must be valid JSON.'
    });
  });

});

test('oversized JSON receives a standardized request-size error', async () => {
  const app = createTestApp({
    reservationClientFactory: () => ({
      async rpc() {
        throw new Error('Oversized JSON must not reach Supabase.');
      }
    })
  });

  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/api/reservations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'x'.repeat(17 * 1024) })
    });
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'REQUEST_TOO_LARGE',
      error: 'The request body is too large.'
    });
  });
});

test('realtime helper broadcasts only safe payload fields to authorized role rooms', () => {
  let emittedRoom;
  let emittedEvent;
  let emittedPayload;
  const rooms = [];
  const io = {
    to(room) {
      rooms.push(room);
      emittedRoom = room;
      const operator = {
        to(nextRoom) {
          rooms.push(nextRoom);
          return operator;
        },
        emit(event, payload) {
          emittedEvent = event;
          emittedPayload = payload;
        }
      };
      return operator;
    }
  };

  assert.equal(broadcastRealtimeEvent(io, 'inventory-updated', {
    eventType: 'received',
    entityId: 'item-123',
    quantity: 50
  }), true);
  assert.deepEqual(rooms, [
    'staff:administrator',
    'staff:manager',
    'staff:inventory-clerk',
    'staff:kitchen-staff'
  ]);
  assert.equal(emittedRoom, 'staff:administrator');
  assert.equal(emittedEvent, 'inventory-updated');
  assert.deepEqual(emittedPayload, { eventType: 'received', entityId: 'item-123' });
});

test('role mapping and event room matrix match the ROMS role model', () => {
  assert.deepEqual(ROLE_ROOMS.Administrator, ['administrator']);
  assert.deepEqual(ROLE_ROOMS.Manager, ['manager']);
  assert.deepEqual(ROLE_ROOMS.Receptionist, ['receptionist', 'cashier']);
  assert.deepEqual(ROLE_ROOMS['Inventory Clerk'], ['inventory-clerk']);
  assert.deepEqual(ROLE_ROOMS['Chef / Kitchen Staff'], ['kitchen-staff']);
  assert.equal(ROLE_ROOMS.Cashier, undefined);
  assert.deepEqual(EVENT_ROOMS['inventory-updated'], [
    'administrator', 'manager', 'inventory-clerk', 'kitchen-staff'
  ]);
  assert.deepEqual(EVENT_ROOMS['reservation-created'], [
    'administrator', 'manager', 'receptionist'
  ]);
  assert.deepEqual(EVENT_ROOMS['reservation-approved'], [
    'administrator', 'manager', 'receptionist'
  ]);
  assert.deepEqual(EVENT_ROOMS['reservation-cancelled'], [
    'administrator', 'manager', 'receptionist'
  ]);
  assert.deepEqual(EVENT_ROOMS['pos-updated'], [
    'administrator', 'manager', 'cashier'
  ]);
  assert.deepEqual(EVENT_ROOMS['shift-closed'], [
    'administrator', 'manager', 'cashier'
  ]);
  assert.deepEqual(EVENT_ROOMS['deposit-recorded'], [
    'administrator', 'manager', 'cashier'
  ]);
  assert.deepEqual(BUSINESS_EVENT_ROLES['low-stock-alert'], [
    'Administrator', 'Manager', 'Inventory Clerk'
  ]);
  assert.deepEqual(BUSINESS_EVENT_ROLES['out-of-stock-alert'], [
    'Administrator', 'Manager', 'Inventory Clerk', 'Chef / Kitchen Staff'
  ]);
  assert.deepEqual(BUSINESS_EVENT_ROLES['high-waste-alert'], [
    'Administrator', 'Manager', 'Chef / Kitchen Staff'
  ]);
  assert.deepEqual(EVENT_ROOMS['production-completed'], [
    'administrator', 'manager', 'kitchen-staff'
  ]);
  assert.deepEqual(EVENT_ROOMS['reservation-rejected'], [
    'administrator', 'manager', 'receptionist'
  ]);
  assert.deepEqual(EVENT_ROOMS['large-sale-recorded'], [
    'administrator', 'manager', 'cashier'
  ]);
  const expectedRolesByEvent = {
    'low-stock-alert': ['Administrator', 'Manager', 'Inventory Clerk'],
    'out-of-stock-alert': ['Administrator', 'Manager', 'Inventory Clerk', 'Chef / Kitchen Staff'],
    'reservation-approved': ['Administrator', 'Manager', 'Receptionist'],
    'reservation-rejected': ['Administrator', 'Manager', 'Receptionist'],
    'reservation-cancelled': ['Administrator', 'Manager', 'Receptionist'],
    'reservation-completed': ['Administrator', 'Manager', 'Receptionist'],
    'production-started': ['Administrator', 'Manager', 'Chef / Kitchen Staff'],
    'production-completed': ['Administrator', 'Manager', 'Chef / Kitchen Staff'],
    'production-delayed': ['Administrator', 'Manager', 'Chef / Kitchen Staff'],
    'production-target-reached': ['Administrator', 'Manager', 'Chef / Kitchen Staff'],
    'shift-opened': ['Administrator', 'Manager', 'Receptionist'],
    'shift-closed': ['Administrator', 'Manager', 'Receptionist'],
    'bill-completed': ['Administrator', 'Manager', 'Receptionist'],
    'large-sale-recorded': ['Administrator', 'Manager', 'Receptionist'],
    'high-waste-alert': ['Administrator', 'Manager', 'Chef / Kitchen Staff'],
    'reservation-reminder': ['Manager', 'Receptionist'],
    'inventory-expiring': ['Manager', 'Inventory Clerk'],
    'inventory-expired': ['Manager', 'Inventory Clerk'],
    'low-stock-reminder': ['Manager', 'Inventory Clerk'],
    'shift-overdue': ['Manager', 'Receptionist'],
    'shift-requires-attention': ['Manager', 'Receptionist'],
    'production-delay-alert': ['Manager', 'Chef / Kitchen Staff'],
    'production-target-warning': ['Manager', 'Chef / Kitchen Staff'],
    'waste-warning': ['Manager', 'Chef / Kitchen Staff'],
    'high-waste-pattern': ['Manager', 'Chef / Kitchen Staff']
  };
  assert.deepEqual(BUSINESS_EVENT_ROLES, expectedRolesByEvent);
});

test('realtime payload validation rejects unknown events and business data', () => {
  assert.equal(sanitizeEventPayload('inventory-updated', {
    eventType: 'adjusted',
    entityId: 'item-123',
    quantity: 40
  })?.quantity, undefined);
  assert.equal(sanitizeEventPayload('inventory-updated', {
    eventType: 'adjusted',
    entityId: 'item-123',
    record: { secret: true }
  })?.record, undefined);
  assert.equal(sanitizeEventPayload('inventory-updated', { eventType: 'invalid' }), null);
  assert.equal(sanitizeEventPayload('notification-created', {
    eventType: 'created',
    entityId: 'notification-1'
  }), null);
  assert.equal(sanitizeEventPayload('notification-created', {
    eventType: 'changed',
    notificationId: 'notification-1'
  }), null);
  assert.deepEqual(sanitizeEventPayload('low-stock-alert', {
    eventType: 'forged-type',
    entityId: 'ingredient-1',
    notificationId: 'notification-1',
    stock: 0
  }), {
    eventType: 'low-stock-alert',
    entityId: 'ingredient-1',
    notificationId: 'notification-1'
  });
  assert.equal(sanitizeEventPayload('low-stock-alert', {
    eventType: 'low-stock-alert',
    entityId: 'ingredient-1'
  }), null);
  assert.equal(sanitizeEventPayload('unknown-event', { eventType: 'changed' }), null);
});

test('authenticated Socket.IO publishers emit role-scoped events with metadata only', async () => {
  const server = http.createServer();
  const realtime = createRealtimeServer(server, {
    allowedOrigins: ['http://localhost:5501'],
    authenticateStaff: async token => ({
      userId: token,
      role: {
        'admin-token': 'Administrator',
        'inventory-token': 'Inventory Clerk',
        'chef-token': 'Chef / Kitchen Staff',
        'receptionist-token': 'Receptionist'
      }[token] || 'Manager'
    }),
    verifyNotification: async (token, notificationId) => {
      if (token !== 'chef-token' || notificationId !== 'notification-1') return null;
      return ['Chef / Kitchen Staff', 'Manager'];
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const manager = connectSocket(baseUrl, {
    auth: { token: 'manager-token' },
    transports: ['websocket']
  });
  const chef = connectSocket(baseUrl, {
    auth: { token: 'chef-token' },
    transports: ['websocket']
  });

  try {
    await Promise.all([once(manager, 'connect'), once(chef, 'connect')]);
    const received = once(manager, 'inventory-updated');
    const acknowledgement = new Promise(resolve => {
      chef.emit('publish-change', {
        event: 'inventory-updated',
        eventType: 'production-consumed',
        entityId: 'ingredient-1',
        quantity: 0
      }, resolve);
    });

    assert.deepEqual(await acknowledgement, { ok: true });
    const [payload] = await received;
    assert.deepEqual(payload, {
      eventType: 'production-consumed',
      entityId: 'ingredient-1'
    });

    const notification = once(manager, 'notification-created');
    const publishNotification = () => new Promise(resolve => {
      chef.emit('publish-change', {
        event: 'notification-created',
        eventType: 'created',
        notificationId: 'notification-1'
      }, resolve);
    });
    assert.deepEqual(await publishNotification(), { ok: true });
    assert.deepEqual((await notification)[0], {
      eventType: 'created',
      notificationId: 'notification-1'
    });
    assert.deepEqual(await publishNotification(), { ok: true, duplicate: true });
    const forgedNotification = await new Promise(resolve => {
      chef.emit('publish-change', {
        event: 'notification-created',
        eventType: 'created',
        notificationId: 'missing-notification'
      }, resolve);
    });
    assert.deepEqual(forgedNotification, {
      ok: false,
      error: 'The notification could not be verified.'
    });

    const denied = new Promise(resolve => {
      const receptionist = connectSocket(baseUrl, {
        auth: { token: 'receptionist-token' },
        transports: ['websocket']
      });
      receptionist.once('connect', () => receptionist.emit('publish-change', {
        event: 'inventory-updated',
        eventType: 'adjusted'
      }, result => {
        resolve(result);
        receptionist.disconnect();
      }));
    });
    assert.equal((await denied).ok, false);

    const rejectJoin = new Promise(resolve => {
      const receptionist = connectSocket(baseUrl, {
        auth: { token: 'receptionist-token' },
        transports: ['websocket']
      });
      receptionist.once('connect', () => receptionist.emit(
        'join-room',
        'staff:inventory-clerk',
        result => {
          resolve(result);
          receptionist.disconnect();
        }
      ));
    });
    assert.deepEqual(await rejectJoin, {
      ok: false,
      error: 'Room membership is assigned by the server.'
    });
  } finally {
    manager.disconnect();
    chef.disconnect();
    await new Promise(resolve => realtime.close(resolve));
  }
});

test('role rooms deliver events only to the configured staff groups', async () => {
  const server = http.createServer();
  const realtime = createRealtimeServer(server, {
    allowedOrigins: ['http://localhost:5501'],
    authenticateStaff: async token => ({
      userId: token,
      role: {
        admin: 'Administrator',
        manager: 'Manager',
        receptionist: 'Receptionist',
        inventory: 'Inventory Clerk',
        kitchen: 'Chef / Kitchen Staff'
      }[token]
    })
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const staff = Object.fromEntries(
    ['admin', 'manager', 'receptionist', 'inventory', 'kitchen'].map(token => [
      token,
      connectSocket(baseUrl, { auth: { token }, transports: ['websocket'] })
    ])
  );

  function expectEvent(socket, event) {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        socket.off(event, onEvent);
        resolve(null);
      }, 1000);
      function onEvent(payload) {
        clearTimeout(timer);
        resolve(payload);
      }
      socket.once(event, onEvent);
    });
  }

  function expectNoEvent(socket, event) {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        socket.off(event, onEvent);
        resolve(true);
      }, 40);
      function onEvent() {
        clearTimeout(timer);
        resolve(false);
      }
      socket.once(event, onEvent);
    });
  }

  const cases = [
    {
      event: 'inventory-updated',
      payload: { eventType: 'adjusted', entityId: 'item-1', quantity: 42 },
      recipients: ['admin', 'manager', 'inventory', 'kitchen'],
      excluded: ['receptionist']
    },
    {
      event: 'low-stock-alert',
      payload: { eventType: 'created', entityId: 'ingredient-1', notificationId: 'notification-low' },
      recipients: ['admin', 'manager', 'inventory'],
      excluded: ['receptionist', 'kitchen']
    },
    {
      event: 'out-of-stock-alert',
      payload: { eventType: 'created', entityId: 'ingredient-2', notificationId: 'notification-out' },
      recipients: ['admin', 'manager', 'inventory', 'kitchen'],
      excluded: ['receptionist']
    },
    {
      event: 'reservation-created',
      payload: { reference: 'RSV-1', guests: 12 },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'reservation-approved',
      payload: { eventType: 'approved', entityId: 'reservation-1', notificationId: 'notification-approved' },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'reservation-cancelled',
      payload: { eventType: 'cancelled', entityId: 'reservation-2', notificationId: 'notification-cancelled' },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'reservation-rejected',
      payload: { eventType: 'created', entityId: 'reservation-3', notificationId: 'notification-reservation-rejected' },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'reservation-completed',
      payload: { eventType: 'created', entityId: 'reservation-4', notificationId: 'notification-reservation-completed' },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'production-started',
      payload: { eventType: 'created', entityId: 'batch-1', notificationId: 'notification-production-started' },
      recipients: ['admin', 'manager', 'kitchen'],
      excluded: ['receptionist', 'inventory']
    },
    {
      event: 'production-completed',
      payload: { eventType: 'created', entityId: 'batch-2', notificationId: 'notification-production-completed' },
      recipients: ['admin', 'manager', 'kitchen'],
      excluded: ['receptionist', 'inventory']
    },
    {
      event: 'production-delayed',
      payload: { eventType: 'created', entityId: 'batch-3', notificationId: 'notification-production-delayed' },
      recipients: ['admin', 'manager', 'kitchen'],
      excluded: ['receptionist', 'inventory']
    },
    {
      event: 'production-target-reached',
      payload: { eventType: 'created', entityId: 'recipe-1:2026-03-19', notificationId: 'notification-production-target' },
      recipients: ['admin', 'manager', 'kitchen'],
      excluded: ['receptionist', 'inventory']
    },
    {
      event: 'pos-updated',
      payload: { eventType: 'bill-closed', entityId: 'bill-1' },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'shift-opened',
      payload: { eventType: 'created', entityId: 'shift-1', notificationId: 'notification-shift-opened' },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'shift-closed',
      payload: { eventType: 'shift-closed', entityId: 'shift-1', notificationId: 'notification-shift-closed' },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'bill-completed',
      payload: { eventType: 'created', entityId: 'bill-1', notificationId: 'notification-bill-completed' },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'large-sale-recorded',
      payload: { eventType: 'created', entityId: 'bill-2', notificationId: 'notification-large-sale' },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'high-waste-alert',
      payload: { eventType: 'created', entityId: '2026-03-19', notificationId: 'notification-high-waste' },
      recipients: ['admin', 'manager', 'kitchen'],
      excluded: ['receptionist', 'inventory']
    },
    {
      event: 'deposit-recorded',
      payload: { eventType: 'deposit-recorded', entityId: 'deposit-1' },
      recipients: ['admin', 'manager', 'receptionist'],
      excluded: ['inventory', 'kitchen']
    },
    {
      event: 'notification-created',
      payload: { eventType: 'created', notificationId: 'notification-1' },
      targetRoles: ['Manager', 'Receptionist'],
      recipients: ['manager', 'receptionist'],
      excluded: ['admin', 'inventory', 'kitchen']
    }
  ];

  try {
    await Promise.all(Object.values(staff).map(socket => once(socket, 'connect')));
    for (const route of cases) {
      const received = route.recipients.map(token => expectEvent(staff[token], route.event));
      const absent = route.excluded.map(token => expectNoEvent(staff[token], route.event));
      assert.equal(broadcastRealtimeEvent(realtime, route.event, route.payload, route.targetRoles), true);
      const deliveries = await Promise.all(received);
      const expectedEventType = route.event === 'reservation-created'
        ? 'created'
        : BUSINESS_EVENT_ROLES[route.event] ? route.event
        : route.payload.eventType;
      assert.ok(deliveries.every(payload => payload?.eventType === expectedEventType));
      assert.ok((await Promise.all(absent)).every(Boolean), `${route.event} reached an unrelated role`);
    }
  } finally {
    Object.values(staff).forEach(socket => socket.disconnect());
    await new Promise(resolve => realtime.close(resolve));
  }
});

test('business event publishers must reference a verified notification', async () => {
  const server = http.createServer();
  const verificationCalls = [];
  const realtime = createRealtimeServer(server, {
    allowedOrigins: ['http://localhost:5501'],
    authenticateStaff: async token => ({
      userId: token,
      role: token === 'manager-token' ? 'Manager' : 'Receptionist'
    }),
    verifyBusinessEvent: async (token, event, notificationId) => {
      verificationCalls.push({ token, event, notificationId });
      return token === 'manager-token'
        && event === 'low-stock-alert'
        && notificationId === 'verified-notification';
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const manager = connectSocket(baseUrl, {
    auth: { token: 'manager-token' },
    transports: ['websocket']
  });
  const receptionist = connectSocket(baseUrl, {
    auth: { token: 'receptionist-token' },
    transports: ['websocket']
  });
  let managerDeliveries = 0;
  let receptionistDeliveries = 0;
  manager.on('low-stock-alert', () => { managerDeliveries += 1; });
  receptionist.on('low-stock-alert', () => { receptionistDeliveries += 1; });

  try {
    await Promise.all([once(manager, 'connect'), once(receptionist, 'connect')]);
    const publish = (notificationId) => new Promise(resolve => {
      manager.emit('publish-change', {
        event: 'low-stock-alert',
        eventType: 'low-stock-alert',
        entityId: 'ingredient-1',
        notificationId
      }, resolve);
    });

    assert.deepEqual(await publish('verified-notification'), { ok: true });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(await publish('forged-notification'), {
      ok: false,
      error: 'The business event could not be verified.'
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(managerDeliveries, 1);
    assert.equal(receptionistDeliveries, 0);
    assert.deepEqual(verificationCalls, [
      { token: 'manager-token', event: 'low-stock-alert', notificationId: 'verified-notification' },
      { token: 'manager-token', event: 'low-stock-alert', notificationId: 'forged-notification' }
    ]);
  } finally {
    manager.disconnect();
    receptionist.disconnect();
    await new Promise(resolve => realtime.close(resolve));
  }
});

test('realtime helper does not broadcast unapproved client event names', () => {
  let emitted = false;
  const io = {
    to() {
      return {
        to() { return this; },
        emit() { emitted = true; }
      };
    }
  };

  assert.equal(broadcastRealtimeEvent(io, 'unapproved-event', { eventType: 'changed' }), false);
  assert.equal(emitted, false);
});
