const cors = require('cors');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const rateLimit = require('express-rate-limit');
const { ApiError } = require('./errors/api-error');
const { errorHandler, sendApiError } = require('./errors/error-handler');
const { createSupabaseStaffAuthenticator } = require('./authentication');
const { createRequireStaff } = require('./middleware/require-staff');
const { createInventoryRouter } = require('./inventory/routes');
const { createProductionRouter } = require('./production/routes');
const { createWasteRouter } = require('./waste/routes');
const { createPosRouter } = require('./pos/routes');
const { createReservationRouter, createTableRouter } = require('./reservations/routes');
const { createNotificationRouter } = require('./notifications/routes');
const { createAdminRouter } = require('./admin/routes');

const RESERVATION_VALIDATION_CODES = new Set([
  'P0001',
  '22007',
  '22023',
  '22P02',
  '23505',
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
  supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY,
  supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY,
  allowedOrigins = [],
  trustProxyHops = 0,
  reservationClientFactory,
  inventoryStaffAuthenticator,
  serviceRoleClient,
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
  const createServiceRoleClient = serviceRoleClient || (
    supabaseUrl && supabaseServiceRoleKey
      ? createClient(supabaseUrl, supabaseServiceRoleKey, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
          detectSessionInUrl: false
        }
      })
      : null
  );
  const app = express();

  app.set('trust proxy', trustProxyHops);
  app.use(cors({
    origin(origin, callback) {
      callback(null, !origin || allowedOrigins.includes(origin));
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  }));
  app.use(express.json({ limit: '16kb' }));

  const reservationLimiter = rateLimit({
    windowMs: Number(process.env.RESERVATION_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.RESERVATION_RATE_LIMIT || 10),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler(request, response) {
      sendApiError(response, new ApiError('Too many reservation requests. Please try again later.', {
        statusCode: 429,
        code: 'RATE_LIMIT_EXCEEDED'
      }));
    }
  });
  const turnstileVerificationLimiter = rateLimit({
    windowMs: Number(process.env.TURNSTILE_VERIFY_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.TURNSTILE_VERIFY_RATE_LIMIT || 10),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler(request, response) {
      sendApiError(response, new ApiError('Too many Turnstile verification requests. Please try again later.', {
        statusCode: 429,
        code: 'RATE_LIMIT_EXCEEDED'
      }));
    }
  });
  const inventoryLimiter = rateLimit({
    windowMs: Number(process.env.INVENTORY_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.INVENTORY_RATE_LIMIT || 120),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler(request, response) {
      sendApiError(response, new ApiError('Too many inventory requests. Please try again later.', {
        statusCode: 429,
        code: 'RATE_LIMIT_EXCEEDED'
      }));
    }
  });
  const productionLimiter = rateLimit({
    windowMs: Number(process.env.PRODUCTION_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.PRODUCTION_RATE_LIMIT || 120),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler(request, response) {
      sendApiError(response, new ApiError('Too many production requests. Please try again later.', {
        statusCode: 429,
        code: 'RATE_LIMIT_EXCEEDED'
      }));
    }
  });
  const wasteLimiter = rateLimit({
    windowMs: Number(process.env.WASTE_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.WASTE_RATE_LIMIT || 120),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler(request, response) {
      sendApiError(response, new ApiError('Too many waste requests. Please try again later.', {
        statusCode: 429,
        code: 'RATE_LIMIT_EXCEEDED'
      }));
    }
  });
  const posLimiter = rateLimit({
    windowMs: Number(process.env.POS_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.POS_RATE_LIMIT || 120),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler(request, response) {
      sendApiError(response, new ApiError('Too many POS requests. Please try again later.', {
        statusCode: 429,
        code: 'RATE_LIMIT_EXCEEDED'
      }));
    }
  });
  const reservationOperationsLimiter = rateLimit({
    windowMs: Number(process.env.RESERVATION_API_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.RESERVATION_API_RATE_LIMIT || 120),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler(request, response) {
      sendApiError(response, new ApiError('Too many reservation and table requests. Please try again later.', {
        statusCode: 429,
        code: 'RATE_LIMIT_EXCEEDED'
      }));
    }
  });
  const notificationLimiter = rateLimit({
    windowMs: Number(process.env.NOTIFICATION_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.NOTIFICATION_RATE_LIMIT || 240),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler(request, response) {
      sendApiError(response, new ApiError('Too many notification requests. Please try again later.', {
        statusCode: 429,
        code: 'RATE_LIMIT_EXCEEDED'
      }));
    }
  });
  const adminLimiter = rateLimit({
    windowMs: Number(process.env.ADMIN_RATE_WINDOW_MS || 15 * 60 * 1000),
    limit: Number(process.env.ADMIN_RATE_LIMIT || 30),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler(request, response) {
      sendApiError(response, new ApiError('Too many administrative requests. Please try again later.', {
        statusCode: 429,
        code: 'RATE_LIMIT_EXCEEDED'
      }));
    }
  });

  app.post('/api/reservations', reservationLimiter, async (request, response) => {
    if (!isValidReservationPayload(request.body)) {
      const message = 'A valid reservation name, date, time, and guest count are required.';
      return sendApiError(response, new ApiError(message, {
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        details: {
          issues: [{
            field: 'body',
            code: 'INVALID_RESERVATION',
            message
          }]
        }
      }));
    }

    const turnstileResult = await turnstileVerifier(
      request.body.turnstileToken,
      request.ip
    );
    if (!turnstileResult.verified) {
      return sendApiError(response, new ApiError(turnstileResult.error, {
        statusCode: turnstileResult.status,
        code: 'TURNSTILE_VERIFICATION_FAILED'
      }));
    }

    let result;
    try {
      const supabase = createReservationClient(request.ip);
      result = await supabase.rpc('public_create_reservation', {
        payload: toReservationRpcPayload(request.body)
      });
    } catch (error) {
      console.error('Reservation service request failed.', error?.code || error?.name || 'unknown_error');
      return sendApiError(response, new ApiError(
        'The reservation service is temporarily unavailable. Please try again.',
        { statusCode: 503, code: 'UPSTREAM_SERVICE_UNAVAILABLE' }
      ));
    }

    if (result.error) {
      const { code, message } = result.error;
      if (code === '23P01' || code === '23505') {
        return sendApiError(response, new ApiError(
          code === '23505'
            ? 'An active reservation already exists for this contact at that date and time.'
            : message,
          {
          statusCode: 409,
          code: 'RESERVATION_CONFLICT'
          }
        ));
      }
      if (RESERVATION_VALIDATION_CODES.has(code)) {
        return sendApiError(response, new ApiError(message, {
          statusCode: 422,
          code: 'VALIDATION_ERROR'
        }));
      }
      console.error('Reservation database request failed.', code || 'unknown_error');
      return sendApiError(response, new ApiError(
        'The reservation service is temporarily unavailable. Please try again.',
        { statusCode: 502, code: 'UPSTREAM_SERVICE_ERROR' }
      ));
    }

    if (typeof result.data !== 'string' || !result.data.trim()) {
      console.error('Reservation database returned an invalid response.');
      return sendApiError(response, new ApiError(
        'The reservation service returned an invalid response. Please try again.',
        { statusCode: 502, code: 'UPSTREAM_INVALID_RESPONSE' }
      ));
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
      return sendApiError(response, new ApiError(result.error, {
        statusCode: result.status,
        code: 'TURNSTILE_VERIFICATION_FAILED'
      }));
    }
    return response.status(200).json({ verified: true });
  });

  const authenticateStaff = inventoryStaffAuthenticator
    || (supabaseUrl && supabasePublishableKey
      ? createSupabaseStaffAuthenticator(supabaseUrl, supabasePublishableKey)
      : null);
  const requireStaff = createRequireStaff(authenticateStaff, createServiceRoleClient);
  app.use(
    '/api/inventory',
    inventoryLimiter,
    createInventoryRouter({
      requireStaff
    })
  );
  app.use('/api/production', productionLimiter, createProductionRouter({ requireStaff }));
  app.use('/api/waste', wasteLimiter, createWasteRouter({ requireStaff }));
  app.use('/api/pos', posLimiter, createPosRouter({ requireStaff }));
  app.use('/api/notifications', notificationLimiter, createNotificationRouter({ requireStaff }));
  app.use('/api/admin', adminLimiter, createAdminRouter({ requireStaff }));
  app.use(
    '/api/staff/reservations',
    reservationOperationsLimiter,
    createReservationRouter({ requireStaff })
  );
  app.use(
    '/api/tables',
    reservationOperationsLimiter,
    createTableRouter({ requireStaff })
  );

  app.get('/api/health', (request, response) => {
    response.status(200).json({ status: 'ok' });
  });

  app.use((request, response) => {
    sendApiError(response, new ApiError('API route not found.', {
      statusCode: 404,
      code: 'NOT_FOUND'
    }));
  });

  app.use(errorHandler);

  return app;
}

module.exports = { createApp, createTurnstileVerifier };
