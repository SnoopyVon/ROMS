const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
const { io: connectSocket } = require('socket.io-client');
const {
  broadcastRealtimeEvent,
  BUSINESS_EVENT_ROLES,
  createRealtimeServer,
  createSupabaseBusinessEventVerifier,
  createSupabaseNotificationVerifier,
  EVENT_ROOMS,
  ROLE_ROOMS,
  sanitizeEventPayload
} = require('../../server/realtime');

const AUTOMATION_EVENT_ROLES = {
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

test('operational automation events use fixed roles and server-assigned rooms', () => {
  for (const [event, roles] of Object.entries(AUTOMATION_EVENT_ROLES)) {
    assert.deepEqual(BUSINESS_EVENT_ROLES[event], roles);
    assert.deepEqual(
      EVENT_ROOMS[event],
      [...new Set(roles.map(role => ROLE_ROOMS[role][0]))]
    );
  }
});

test('default Supabase event verifiers can be created with the configured client factory', () => {
  assert.equal(typeof createSupabaseBusinessEventVerifier(
    'https://example.supabase.co',
    'publishable-test-key'
  ), 'function');
  assert.equal(typeof createSupabaseNotificationVerifier(
    'https://example.supabase.co',
    'publishable-test-key'
  ), 'function');
});

test('automation event payloads are limited to verified IDs', () => {
  for (const event of Object.keys(AUTOMATION_EVENT_ROLES)) {
    assert.deepEqual(
      sanitizeEventPayload(event, {
        eventType: 'forged',
        entityId: 'batch-1',
        notificationId: 'notice-1',
        privateDetails: 'must not be forwarded'
      }),
      {
        eventType: event,
        entityId: 'batch-1',
        notificationId: 'notice-1'
      }
    );
    assert.equal(sanitizeEventPayload(event, { entityId: 'batch-1' }), null);
  }
});

test('automation events broadcast identifiers only to their configured rooms', () => {
  for (const event of Object.keys(AUTOMATION_EVENT_ROLES)) {
    const rooms = [];
    let emittedEvent;
    let emittedPayload;
    const broadcaster = {
      to(room) {
        rooms.push(room);
        return this;
      },
      emit(name, payload) {
        emittedEvent = name;
        emittedPayload = payload;
      }
    };
    const io = { to: broadcaster.to.bind(broadcaster) };
    const payload = {
      entityId: 'batch-1',
      notificationId: 'notice-1',
      privateDetails: 'must not be forwarded'
    };

    assert.equal(broadcastRealtimeEvent(io, event, payload), true);
    assert.deepEqual(rooms, EVENT_ROOMS[event].map(room => `staff:${room}`));
    assert.equal(emittedEvent, event);
    assert.deepEqual(emittedPayload, {
      eventType: event,
      entityId: 'batch-1',
      notificationId: 'notice-1'
    });
  }
});

test('Socket.IO rejects missing, invalid, inactive, and unknown-role accounts', async () => {
  const server = http.createServer();
  const realtime = createRealtimeServer(server, {
    authenticateStaff: async token => {
      if (token === 'inactive-token') return null;
      if (token === 'unknown-role-token') return { userId: 'user-1', role: 'Unknown Role' };
      if (token === 'valid-token') return { userId: 'user-1', role: 'Manager' };
      return null;
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    for (const auth of [{}, { token: 'invalid-token' }, { token: 'inactive-token' }, { token: 'unknown-role-token' }]) {
      const socket = connectSocket(baseUrl, {
        auth,
        transports: ['websocket'],
        reconnection: false
      });
      const [error] = await once(socket, 'connect_error');
      assert.match(error.message, /Authentication|active staff/);
      socket.disconnect();
    }

    const socket = connectSocket(baseUrl, {
      auth: { token: 'valid-token' },
      transports: ['websocket'],
      reconnection: false
    });
    await once(socket, 'connect');
    socket.disconnect();
  } finally {
    await new Promise(resolve => realtime.close(resolve));
  }
});

test('connected sockets are disconnected when account role or active status changes', async () => {
  const accounts = {
    'manager-token': { userId: 'manager-1', role: 'Manager', active: true },
    'staff-token': { userId: 'staff-1', role: 'Receptionist', active: true }
  };
  const server = http.createServer();
  const realtime = createRealtimeServer(server, {
    authenticateStaff: async token => {
      const account = accounts[token];
      return account?.active ? { userId: account.userId, role: account.role } : null;
    },
    authRevalidationIntervalMs: 10
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const manager = connectSocket(baseUrl, {
    auth: { token: 'manager-token' },
    transports: ['websocket'],
    reconnection: false
  });
  const staff = connectSocket(baseUrl, {
    auth: { token: 'staff-token' },
    transports: ['websocket'],
    reconnection: false
  });

  try {
    await Promise.all([once(manager, 'connect'), once(staff, 'connect')]);
    const managerDisconnected = once(manager, 'disconnect');
    const staffDisconnected = once(staff, 'disconnect');
    accounts['manager-token'].role = 'Receptionist';
    accounts['staff-token'].active = false;

    assert.equal((await managerDisconnected)[0], 'io server disconnect');
    assert.equal((await staffDisconnected)[0], 'io server disconnect');
  } finally {
    manager.disconnect();
    staff.disconnect();
    await new Promise(resolve => realtime.close(resolve));
  }
});

test('client event publications are rate-limited per authenticated socket', async () => {
  const server = http.createServer();
  const realtime = createRealtimeServer(server, {
    authenticateStaff: async token => ({ userId: token, role: 'Manager' })
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = connectSocket(`http://127.0.0.1:${server.address().port}`, {
    auth: { token: 'manager-token' },
    transports: ['websocket'],
    reconnection: false
  });

  try {
    await once(socket, 'connect');
    const publish = () => new Promise(resolve => {
      socket.emit('publish-change', {
        event: 'inventory-updated',
        eventType: 'changed'
      }, resolve);
    });
    for (let count = 0; count < 30; count += 1) {
      assert.deepEqual(await publish(), { ok: true });
    }
    assert.deepEqual(await publish(), {
      ok: false,
      error: 'Realtime event rate limit exceeded.'
    });
  } finally {
    socket.disconnect();
    await new Promise(resolve => realtime.close(resolve));
  }
});
