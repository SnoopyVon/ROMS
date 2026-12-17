(function initializeRomsRealtime(root) {
  if (!root.io || !root.supabaseClient) return;

  const realtimeEvents = [
    'reservation-created',
    'reservation-approved',
    'reservation-rejected',
    'reservation-cancelled',
    'reservation-completed',
    'reservation-reminder',
    'inventory-updated',
    'low-stock-alert',
    'out-of-stock-alert',
    'inventory-expiring',
    'inventory-expired',
    'low-stock-reminder',
    'pos-updated',
    'shift-opened',
    'shift-closed',
    'shift-overdue',
    'shift-requires-attention',
    'bill-completed',
    'large-sale-recorded',
    'production-started',
    'production-completed',
    'production-delayed',
    'production-delay-alert',
    'production-target-reached',
    'production-target-warning',
    'high-waste-alert',
    'waste-warning',
    'high-waste-pattern',
    'deposit-recorded',
    'notification-created'
  ];
  let socket = null;

  function connect(session) {
    if (!session?.access_token) return disconnect();
    const apiBaseUrl = typeof root.ROMS_API_BASE_URL === 'string'
      ? root.ROMS_API_BASE_URL.trim().replace(/\/+$/, '')
      : '';
    if (!apiBaseUrl) {
      disconnect();
      console.error('Socket.IO backend URL is not configured.');
      return;
    }
    if (socket) socket.disconnect();
    socket = root.io(apiBaseUrl, {
      auth: { token: session.access_token },
      transports: ['websocket', 'polling']
    });

    realtimeEvents.forEach(event => {
      socket.on(event, payload => {
        root.dispatchEvent(new CustomEvent('roms-realtime-event', {
          detail: { event, payload }
        }));
      });
    });
  }

  function disconnect() {
    if (socket) socket.disconnect();
    socket = null;
  }

  function refreshAuthentication() {
    root.supabaseClient.auth.getSession().then(({ data, error }) => {
      if (error) throw error;
      connect(data.session);
    }).catch(error => {
      disconnect();
      console.error('Socket.IO authentication could not be refreshed.', error);
    });
  }

  function publishChange(event, eventType = 'changed', entityId, notificationId) {
    if (!socket) return false;
    const payload = { event, eventType };
    if (typeof entityId === 'string' && entityId) payload.entityId = entityId;
    if (typeof notificationId === 'string' && notificationId) payload.notificationId = notificationId;
    socket.emit('publish-change', payload, result => {
      if (!result?.ok) {
        console.warn('Socket.IO change notification was not accepted.', result?.error || 'unknown_error');
      }
    });
    return true;
  }

  root.romsRealtime = { publishChange, refreshAuthentication };
  root.supabaseClient.auth.getSession().then(({ data }) => connect(data.session));
  root.supabaseClient.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') connect(session);
    if (event === 'SIGNED_OUT') disconnect();
  });
})(window);
