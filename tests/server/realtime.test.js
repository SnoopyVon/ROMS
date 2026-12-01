const test = require('node:test');
const assert = require('node:assert/strict');
const {
  broadcastRealtimeEvent,
  BUSINESS_EVENT_ROLES,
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
