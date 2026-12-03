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

function createTurnstileVerifier({
  secretKey = process.env.TURNSTILE_SECRET_KEY,
  fetchImpl = fetch
} = {}) {
  return async function verifyTurnstileToken(token, clientIp) {
    if (!secretKey) {
      return {
        verified: false,
        status: 503,
        error: 'Turnstile verification is not configured.'
      };
    }

    const responseToken = typeof token === 'string' ? token.trim() : '';
    if (!responseToken) {
      return {
        verified: false,
        status: 400,
        error: 'A Turnstile token is required.'
      };
    }
    if (responseToken.length > 2048) {
      return {
        verified: false,
        status: 400,
        error: 'The Turnstile token is invalid.'
      };
    }

    try {
      const form = new URLSearchParams();
      form.set('secret', secretKey);
      form.set('response', responseToken);
      if (clientIp) form.set('remoteip', clientIp);
      const verification = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
        signal: AbortSignal.timeout(5000)
      });
      const result = await verification.json();
      if (!verification.ok || result?.success !== true) {
        return {
          verified: false,
          status: 403,
          error: 'Captcha verification failed.'
        };
      }
      return { verified: true };
    } catch (error) {
      console.error('Turnstile verification failed.', error?.name || 'unknown_error');
      return {
        verified: false,
        status: 502,
        error: 'Captcha verification is temporarily unavailable.'
      };
    }
  };
}

function createApp({
  supabaseUrl = process.env.SUPABASE_URL,
  supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY,
  allowedOrigins = [],
  trustProxyHops = 0,
  reservationClientFactory,
  turnstileVerifier = createTurnstileVerifier(),
  onReservationCreated
} = {}) {
  if (!reservationClientFactory && (!supabaseUrl || !supabaseServiceRoleKey)) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured.');
  }
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0) {
    throw new Error('TRUST_PROXY_HOPS must be a non-negative integer.');
  }

  const createReservationClient = reservationClientFactory || (clientIp => createClient(
    supabaseUrl,
    supabaseServiceRoleKey,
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
  const turnstileVerificationLimiter = rateLimit({
    windowMs: Number(process.env.TURNSTILE_VERIFY_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.TURNSTILE_VERIFY_RATE_LIMIT || 10),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many Turnstile verification requests. Please try again later.' }
  });

  app.post('/api/reservations', reservationLimiter, async (request, response) => {
    if (!isValidReservationPayload(request.body)) {
      return response.status(400).json({
        error: 'A valid reservation name, date, time, and guest count are required.'
      });
    }

    const turnstileResult = await turnstileVerifier(
      request.body.turnstileToken,
      request.ip
    );
    if (!turnstileResult.verified) {
      return response.status(turnstileResult.status).json({ error: turnstileResult.error });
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

  app.post('/api/verify-turnstile', turnstileVerificationLimiter, async (request, response) => {
    const result = await turnstileVerifier(request.body?.token, request.ip);
    if (!result.verified) {
      return response.status(result.status).json({ error: result.error });
    }
    return response.status(200).json({ verified: true });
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

module.exports = { createApp, createTurnstileVerifier };
