const { Server } = require('socket.io');
const { createClient } = require('@supabase/supabase-js');
const { createSupabaseStaffAuthenticator } = require('./authentication');

const ROLE_ROOMS = Object.freeze({
  Administrator: ['administrator'],
  Manager: ['manager'],
  Receptionist: ['receptionist', 'cashier'],
  'Inventory Clerk': ['inventory-clerk'],
  'Chef / Kitchen Staff': ['kitchen-staff']
});
const BUSINESS_EVENT_ROLES = Object.freeze({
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
});
const BUSINESS_EVENT_NAMES = new Set(Object.keys(BUSINESS_EVENT_ROLES));
const POS_BUSINESS_EVENTS = new Set([
  'shift-opened', 'shift-closed', 'bill-completed', 'large-sale-recorded'
]);
const businessEventRooms = Object.fromEntries(Object.entries(BUSINESS_EVENT_ROLES).map(([event, roles]) => [
  event,
  [...new Set(roles.map(role => role === 'Receptionist' && POS_BUSINESS_EVENTS.has(event)
    ? 'cashier'
    : ROLE_ROOMS[role][0]))]
]));
const EVENT_ROOMS = Object.freeze({
  'reservation-created': ['administrator', 'manager', 'receptionist'],
  ...businessEventRooms,
  'inventory-updated': ['administrator', 'manager', 'inventory-clerk', 'kitchen-staff'],
  'pos-updated': ['administrator', 'manager', 'cashier'],
  'deposit-recorded': ['administrator', 'manager', 'cashier'],
  'notification-created': [
    'administrator',
    'manager',
    'receptionist',
    'inventory-clerk',
    'kitchen-staff',
    'cashier'
  ]
});

const CLIENT_PUBLISHABLE_EVENTS = new Set([
  'inventory-updated',
  'pos-updated',
  'notification-created',
  ...BUSINESS_EVENT_NAMES
]);
const EVENT_TYPES = new Set([
  'created',
  'approved',
  'cancelled',
  'updated',
  'deleted',
  'received',
  'adjusted',
  'count-adjusted',
  'production-consumed',
  'waste-recorded',
  'completed',
  'bill-saved',
  'bill-closed',
  'shift-opened',
  'shift-closed',
  'cash-recorded',
  'deposit-recorded',
  'deposit-updated',
  'approval-updated',
  'booking-resolved',
  'changed'
]);
const PUBLISH_WINDOW_MS = 10000;
const MAX_PUBLISHES_PER_WINDOW = 30;
const AUTH_REVALIDATION_INTERVAL_MS = 60000;

function normalizeOrigins(value) {
  return (value || [])
    .map(origin => String(origin).trim())
    .filter(Boolean);
}

function sanitizeEventPayload(event, payload = {}) {
  if (!EVENT_ROOMS[event] || payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const isBusinessEvent = BUSINESS_EVENT_NAMES.has(event);
  const eventType = isBusinessEvent
    ? event
    : event === 'reservation-created'
      ? 'created'
      : payload.eventType;
  if (!isBusinessEvent && !EVENT_TYPES.has(eventType)) return null;

  const sanitized = { eventType };
  if (typeof payload.entityId === 'string') {
    const entityId = payload.entityId.trim();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(entityId)) return null;
    sanitized.entityId = entityId;
  }
  if (isBusinessEvent) {
    if (!sanitized.entityId || typeof payload.notificationId !== 'string') return null;
    const notificationId = payload.notificationId.trim();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(notificationId)) return null;
    sanitized.notificationId = notificationId;
  }
  if (event === 'notification-created') {
    if (eventType !== 'created' || typeof payload.notificationId !== 'string') return null;
    const notificationId = payload.notificationId.trim();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(notificationId)) return null;
    sanitized.notificationId = notificationId;
  }
  return sanitized;
}

function createSupabaseBusinessEventVerifier(
  supabaseUrl,
  supabasePublishableKey,
  createClientImpl = createClient
) {
  return async (token, event, notificationId) => {
    if (!supabaseUrl || !supabasePublishableKey || !BUSINESS_EVENT_NAMES.has(event)) return false;
    const client = createClientImpl(supabaseUrl, supabasePublishableKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false
      },
      global: {
        headers: { Authorization: `Bearer ${token}` }
      }
    });
    const { data, error } = await client
      .from('notifications')
      .select('id,type,target_roles')
      .eq('id', notificationId)
      .maybeSingle();
    if (error) throw new Error(`Business event verification failed: ${error.message}`);
    const expectedRoles = BUSINESS_EVENT_ROLES[event];
    return Boolean(data
      && data.id === notificationId
      && data.type === event
      && Array.isArray(data.target_roles)
      && expectedRoles.length === data.target_roles.length
      && expectedRoles.every(role => data.target_roles.includes(role)));
  };
}

function createSupabaseNotificationVerifier(
  supabaseUrl,
  supabasePublishableKey,
  createClientImpl = createClient
) {
  return async (token, notificationId) => {
    if (!supabaseUrl || !supabasePublishableKey) return null;
    const client = createClientImpl(supabaseUrl, supabasePublishableKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false
      },
      global: {
        headers: { Authorization: `Bearer ${token}` }
      }
    });
    const notification = await client
      .from('notifications')
      .select('id,target_roles')
      .eq('id', notificationId)
      .maybeSingle();
    if (notification.error) throw new Error(`Notification verification failed: ${notification.error.message}`);
    if (notification.data?.id === notificationId && Array.isArray(notification.data.target_roles)) {
      return notification.data.target_roles;
    }

    const posNotification = await client
      .from('pos_notifications')
      .select('id,target_role')
      .eq('id', notificationId)
      .maybeSingle();
    if (posNotification.error) throw new Error(`Notification verification failed: ${posNotification.error.message}`);
    if (posNotification.data?.id === notificationId && typeof posNotification.data.target_role === 'string') {
      return [posNotification.data.target_role];
    }
    return null;
  };
}

function acknowledge(callback, result) {
  if (typeof callback === 'function') callback(result);
}

function createRealtimeServer(httpServer, {
  supabaseUrl = process.env.SUPABASE_URL,
  supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY,
  allowedOrigins = normalizeOrigins((process.env.FRONTEND_ORIGINS || '').split(',')),
  authenticateStaff,
  verifyBusinessEvent,
  verifyNotification,
  authRevalidationIntervalMs = AUTH_REVALIDATION_INTERVAL_MS
} = {}) {
  const authenticate = authenticateStaff
    || (supabaseUrl && supabasePublishableKey
      ? createSupabaseStaffAuthenticator(supabaseUrl, supabasePublishableKey)
      : null);
  if (!authenticate) {
    throw new Error('Supabase URL and publishable key are required for Socket.IO authentication.');
  }
  const verifyEvent = verifyBusinessEvent
    || createSupabaseBusinessEventVerifier(supabaseUrl, supabasePublishableKey);
  const verifyNotificationRecord = verifyNotification
    || createSupabaseNotificationVerifier(supabaseUrl, supabasePublishableKey);

  const io = new Server(httpServer, {
    maxHttpBufferSize: 16 * 1024,
    cors: {
      origin(origin, callback) {
        callback(null, !origin || allowedOrigins.includes(origin));
      },
      methods: ['GET', 'POST'],
      credentials: true
    }
  });
  const recentEventIds = new Map();

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token !== 'string' || !token.trim()) {
        return next(new Error('Authentication is required.'));
      }

      const staff = await authenticate(token);
      const roleRooms = staff && ROLE_ROOMS[staff.role];
      if (!roleRooms) {
        return next(new Error('A valid active staff account is required.'));
      }

      socket.data.userId = staff.userId;
      socket.data.role = staff.role;
      socket.data.roleRooms = roleRooms;
      await socket.join(roleRooms.map(room => `staff:${room}`));
      return next();
    } catch (error) {
      return next(new Error('Realtime authentication failed.'));
    }
  });

  io.on('connection', socket => {
    let revalidationInProgress = false;
    const revalidationTimer = setInterval(async () => {
      if (revalidationInProgress || !socket.connected) return;
      revalidationInProgress = true;
      try {
        const staff = await authenticate(socket.handshake.auth?.token);
        if (!staff
          || staff.userId !== socket.data.userId
          || staff.role !== socket.data.role
          || !ROLE_ROOMS[staff.role]) {
          socket.disconnect(true);
        }
      } catch (error) {
        console.error('Realtime session revalidation failed.', error?.name || 'unknown_error');
        socket.disconnect(true);
      } finally {
        revalidationInProgress = false;
      }
    }, authRevalidationIntervalMs);
    revalidationTimer.unref?.();
    socket.once('disconnect', () => clearInterval(revalidationTimer));

    socket.on('join-room', (_room, callback) => {
      acknowledge(callback, { ok: false, error: 'Room membership is assigned by the server.' });
    });

    socket.on('publish-change', async (request, callback) => {
      const event = request?.event;
      const targetRooms = EVENT_ROOMS[event];
      if (!CLIENT_PUBLISHABLE_EVENTS.has(event) || !socket.data.roleRooms?.some(room => targetRooms?.includes(room))) {
        acknowledge(callback, { ok: false, error: 'This account cannot publish that event.' });
        return;
      }

      const payload = sanitizeEventPayload(event, request);
      if (!payload) {
        acknowledge(callback, { ok: false, error: 'The event payload is invalid.' });
        return;
      }

      const now = Date.now();
      const recentPublishes = (socket.data.recentPublishes || [])
        .filter(timestamp => now - timestamp < PUBLISH_WINDOW_MS);
      if (recentPublishes.length >= MAX_PUBLISHES_PER_WINDOW) {
        socket.data.recentPublishes = recentPublishes;
        acknowledge(callback, { ok: false, error: 'Realtime event rate limit exceeded.' });
        return;
      }
      socket.data.recentPublishes = [...recentPublishes, now];

      if (BUSINESS_EVENT_NAMES.has(event)) {
        if (!payload.notificationId) {
          acknowledge(callback, { ok: false, error: 'A business event notification ID is required.' });
          return;
        }
        try {
          const token = socket.handshake.auth?.token;
          if (!await verifyEvent(token, event, payload.notificationId)) {
            acknowledge(callback, { ok: false, error: 'The business event could not be verified.' });
            return;
          }
        } catch (error) {
          console.error('Business event verification failed.', error?.name || 'unknown_error');
          acknowledge(callback, { ok: false, error: 'The business event could not be verified.' });
          return;
        }
      }

      let notificationRoles;
      if (event === 'notification-created') {
        try {
          const token = socket.handshake.auth?.token;
          notificationRoles = await verifyNotificationRecord(token, payload.notificationId);
          if (!Array.isArray(notificationRoles)
            || !notificationRoles.includes(socket.data.role)
            || notificationRoles.some(role => !ROLE_ROOMS[role])) {
            acknowledge(callback, { ok: false, error: 'The notification could not be verified.' });
            return;
          }
        } catch (error) {
          console.error('Notification verification failed.', error?.name || 'unknown_error');
          acknowledge(callback, { ok: false, error: 'The notification could not be verified.' });
          return;
        }
      }

      const dedupeId = payload.notificationId || payload.entityId;
      if ((event === 'notification-created' || BUSINESS_EVENT_NAMES.has(event)) && dedupeId) {
        const notificationKey = `${event}:${dedupeId}`;
        const publishedAt = recentEventIds.get(notificationKey);
        if (publishedAt && now - publishedAt < PUBLISH_WINDOW_MS) {
          acknowledge(callback, { ok: true, duplicate: true });
          return;
        }
        recentEventIds.set(notificationKey, now);
        for (const [id, timestamp] of recentEventIds) {
          if (now - timestamp >= PUBLISH_WINDOW_MS) recentEventIds.delete(id);
        }
      }

      broadcastRealtimeEvent(io, event, payload, notificationRoles);
      acknowledge(callback, { ok: true });
    });
  });

  return io;
}

function broadcastRealtimeEvent(io, event, payload = {}, notificationRoles) {
  const targetRooms = event === 'notification-created'
    ? [...new Set((notificationRoles || []).flatMap(role => ROLE_ROOMS[role] || []).map(room => room))]
    : EVENT_ROOMS[event];
  const sanitized = sanitizeEventPayload(event, payload);
  if (!io || typeof io.to !== 'function' || !targetRooms?.length || !sanitized) return false;

  let broadcast = io.to(`staff:${targetRooms[0]}`);
  for (const room of targetRooms.slice(1)) {
    broadcast = broadcast.to(`staff:${room}`);
  }
  if (process.env.NODE_ENV !== 'production') {
    console.info('[SOCKET EMIT]', event, sanitized.eventType);
  }
  broadcast.emit(event, sanitized);
  return true;
}

module.exports = {
  broadcastRealtimeEvent,
  BUSINESS_EVENT_ROLES,
  createRealtimeServer,
  createSupabaseBusinessEventVerifier,
  createSupabaseNotificationVerifier,
  EVENT_ROOMS,
  ROLE_ROOMS,
  sanitizeEventPayload
};
