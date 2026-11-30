require('dotenv').config();

const http = require('node:http');
const { createApp } = require('./app');
const { createRealtimeServer, broadcastRealtimeEvent } = require('./realtime');

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
const allowedOrigins = (process.env.FRONTEND_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be a valid TCP port.');
}

let realtimeServer;
const app = createApp({
  allowedOrigins,
  trustProxyHops,
  onReservationCreated(payload) {
    const eventPayload = { eventType: 'created', entityId: payload.reference };
    broadcastRealtimeEvent(realtimeServer, 'reservation-created', eventPayload);
  }
});
const httpServer = http.createServer(app);
realtimeServer = createRealtimeServer(httpServer, { allowedOrigins });
httpServer.listen(port, host, () => {
  console.log(`ROMS API listening on http://${host}:${port}`);
});
