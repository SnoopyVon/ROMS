const cors = require('cors');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const rateLimit = require('express-rate-limit');

const RESERVATION_VALIDATION_CODES = new Set([
  'P0001',
  '22007',
  '22023',
  '22P02',
  '23514'
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalTextFieldsAreValid(payload) {
  return [
    'email',
    'phone',
    'occasion',
    'preference',
    'request',
    'website',
    'packageChargeItemId'
  ].every(key => payload[key] === undefined || typeof payload[key] === 'string');
}

function optionalCountsAreValid(payload) {
  return ['guests', 'adults', 'seniorPwdCount', 'children'].every(
    key => payload[key] === undefined || Number.isInteger(payload[key])
  );
}

function isValidReservationPayload(payload) {
  if (!isRecord(payload)) return false;
  if (typeof payload.name !== 'string' || !payload.name.trim()) return false;
  if (typeof payload.date !== 'string' || !payload.date.trim()) return false;
  if (typeof payload.time !== 'string' || !payload.time.trim()) return false;
  if (!optionalTextFieldsAreValid(payload) || !optionalCountsAreValid(payload)) return false;
  if (!Number.isInteger(payload.adults) && !Number.isInteger(payload.guests)) return false;
  if (
    payload.packageUnitPrice !== undefined
    && payload.packageUnitPrice !== null
    && (typeof payload.packageUnitPrice !== 'number' || !Number.isFinite(payload.packageUnitPrice))
  ) {
    return false;
  }
  return true;
}

function toReservationRpcPayload(payload) {
  return {
    name: payload.name,
    email: payload.email,
    phone: payload.phone,
    reservation_date: payload.date,
    reservation_time: payload.time,
    guests: payload.guests,
    adults: payload.adults ?? payload.guests,
    senior_pwd_count: payload.seniorPwdCount ?? 0,
    children: payload.children ?? 0,
    package_charge_item_id: payload.packageChargeItemId || null,
    package_unit_price: payload.packageUnitPrice ?? null,
    occasion: payload.occasion,
    preference: payload.preference,
    request: payload.request,
    website: payload.website
  };
}

function createApp({
  supabaseUrl = process.env.SUPABASE_URL,
  supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY,
  allowedOrigins = [],
  trustProxyHops = 0,
  reservationClientFactory,
  onReservationCreated
} = {}) {
  if (!reservationClientFactory && (!supabaseUrl || !supabasePublishableKey)) {
    throw new Error('SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY must be configured.');
  }
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0) {
    throw new Error('TRUST_PROXY_HOPS must be a non-negative integer.');
  }

  const createReservationClient = reservationClientFactory || (clientIp => createClient(
    supabaseUrl,
    supabasePublishableKey,
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false
      },
      global: {
        headers: { 'x-forwarded-for': clientIp }
      }
    }
  ));
  const app = express();

  app.set('trust proxy', trustProxyHops);
  app.use(cors({
    origin(origin, callback) {
      callback(null, !origin || allowedOrigins.includes(origin));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type']
  }));
  app.use(express.json({ limit: '16kb' }));

  const reservationLimiter = rateLimit({
    windowMs: Number(process.env.RESERVATION_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.RESERVATION_RATE_LIMIT || 10),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many reservation requests. Please try again later.' }
  });

  app.post('/api/reservations', reservationLimiter, async (request, response) => {
    if (!isValidReservationPayload(request.body)) {
      return response.status(400).json({
        error: 'A valid reservation name, date, time, and guest count are required.'
      });
    }

    let result;
    try {
      const supabase = createReservationClient(request.ip);
      result = await supabase.rpc('public_create_reservation', {
        payload: toReservationRpcPayload(request.body)
      });
    } catch (error) {
      console.error('Reservation service request failed.', error?.code || error?.name || 'unknown_error');
      return response.status(503).json({
        error: 'The reservation service is temporarily unavailable. Please try again.'
      });
    }

    if (result.error) {
      const { code, message } = result.error;
      if (code === '23P01') {
        return response.status(409).json({ error: message });
      }
      if (RESERVATION_VALIDATION_CODES.has(code)) {
        return response.status(422).json({ error: message });
      }
      console.error('Reservation database request failed.', code || 'unknown_error');
      return response.status(502).json({
        error: 'The reservation service is temporarily unavailable. Please try again.'
      });
    }

    if (typeof result.data !== 'string' || !result.data.trim()) {
      console.error('Reservation database returned an invalid response.');
      return response.status(502).json({
        error: 'The reservation service returned an invalid response. Please try again.'
      });
    }

    const reference = result.data;
    if (typeof onReservationCreated === 'function') {
      onReservationCreated({ reference });
    }
    return response.status(201).json({ reference });
  });

  app.post('/api/verify-turnstile', async (request, response) => {
    const secret = process.env.TURNSTILE_SECRET_KEY;
    const token = typeof request.body?.token === 'string' ? request.body.token.trim() : '';
    if (!secret) {
      return response.status(503).json({ error: 'Turnstile verification is not configured.' });
    }
    if (!token) {
      return response.status(400).json({ error: 'A Turnstile token is required.' });
    }

    try {
      const form = new URLSearchParams();
      form.set('secret', secret);
      form.set('response', token);
      if (request.ip) form.set('remoteip', request.ip);
      const verification = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form
      });
      const result = await verification.json();
      if (!verification.ok || result.success !== true) {
        return response.status(403).json({ error: 'Captcha verification failed.' });
      }
      return response.status(200).json({ verified: true });
    } catch (error) {
      console.error('Turnstile verification failed.', error?.name || 'unknown_error');
      return response.status(502).json({ error: 'Captcha verification is temporarily unavailable.' });
    }
  });

  app.get('/api/health', (request, response) => {
    response.status(200).json({ status: 'ok' });
  });

  app.use((request, response) => {
    response.status(404).json({ error: 'API route not found.' });
  });

  app.use((error, request, response, next) => {
    if (error?.type === 'entity.too.large') {
      return response.status(413).json({ error: 'Reservation request is too large.' });
    }
    if (error instanceof SyntaxError && Object.prototype.hasOwnProperty.call(error, 'body')) {
      return response.status(400).json({ error: 'Request body must be valid JSON.' });
    }
    console.error('API request failed.', error?.name || 'unknown_error');
    return response.status(500).json({ error: 'The API could not process this request.' });
  });

  return app;
}

module.exports = { createApp };
