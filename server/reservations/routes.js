const express = require('express');
const { ApiError, ValidationError } = require('../errors/api-error');
const { requireRoles } = require('../middleware/require-staff');
const { validateRequest } = require('../middleware/validate-request');
const { mapOperationalDatabaseError, requireServiceClient } = require('../operations/database-errors');

const DATABASE_MAX_GUESTS = 1000;
const DATABASE_MAX_TABLE_CAPACITY = 1000;
const MAX_GUESTS = Number(process.env.RESERVATION_MAX_GUESTS || DATABASE_MAX_GUESTS);
const MAX_TABLE_CAPACITY = Number(process.env.TABLE_MAX_CAPACITY || DATABASE_MAX_TABLE_CAPACITY);
const RESERVATION_ROLES = ['Administrator', 'Manager', 'Receptionist'];
const ACTIVE_RESERVATION_STATUSES = ['Pending', 'Confirmed', 'Seated'];
const RESERVATION_STATUSES = ['Pending', 'Confirmed', 'Cancelled', 'Seated', 'Completed', 'No-show'];
const RESERVATION_TYPES = ['Reservation', 'Walk-in'];
const SOURCE_TYPES = ['Website', 'Phone', 'Facebook', 'Walk-in', 'Other'];
const TABLE_TYPES = ['Family', 'Casual', 'Unassigned'];
const TABLE_AREAS = ['Front', 'Back', 'Unassigned'];
const EMAIL_PATTERN = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;
const TABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/;
const RESERVATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const RESERVATION_CREATE_FIELDS = {
  id: { type: 'text', required: true, minLength: 1, maxLength: 64 },
  name: { type: 'text', required: true, minLength: 1, maxLength: 160 },
  email: { type: 'text', maxLength: 254 },
  phone: { type: 'text', maxLength: 40 },
  reservation_date: { type: 'date', required: true },
  reservation_time: { type: 'time', required: true },
  guests: { type: 'integer', required: true, min: 1, max: MAX_GUESTS },
  adults: { type: 'integer', required: true, min: 0, max: MAX_GUESTS },
  senior_pwd_count: { type: 'integer', required: true, min: 0, max: MAX_GUESTS },
  children: { type: 'integer', required: true, min: 0, max: MAX_GUESTS },
  source: { type: 'enumeration', values: SOURCE_TYPES, required: true, nullable: true },
  occasion: { type: 'text', maxLength: 120 },
  status: { type: 'enumeration', values: RESERVATION_STATUSES, required: true },
  preference: { type: 'text', maxLength: 500 },
  request: { type: 'text', maxLength: 2000 },
  table_id: { type: 'text', required: true, nullable: true, maxLength: 40 },
  type: { type: 'enumeration', values: RESERVATION_TYPES, required: true },
  actual_covers: { type: 'integer', required: true, nullable: true, min: 0, max: MAX_GUESTS },
  last_correction_reason: { type: 'text', maxLength: 500 },
  package_charge_item_id: { type: 'text', required: true, nullable: true, maxLength: 100 },
  package_tier_id: { type: 'text', required: true, nullable: true, maxLength: 100 },
  package_pax_count: { type: 'integer', required: true, nullable: true, min: 1, max: MAX_GUESTS },
  package_override_reason: { type: 'text', maxLength: 500 }
};
const reservationCreateSchema = { body: RESERVATION_CREATE_FIELDS };
const reservationUpdateSchema = {
  params: { id: { type: 'text', required: true, minLength: 1, maxLength: 64 } },
  body: {
    ...RESERVATION_CREATE_FIELDS,
    id: undefined,
    expected_updated_at: { type: 'timestamp', required: true }
  }
};
delete reservationUpdateSchema.body.id;
const reservationDeleteSchema = {
  params: { id: { type: 'text', required: true, minLength: 1, maxLength: 64 } },
  body: { expected_updated_at: { type: 'timestamp', required: true } }
};
const tableCreateSchema = {
  body: {
    id: { type: 'text', required: true, minLength: 1, maxLength: 40 },
    seats: { type: 'integer', required: true, min: 1, max: MAX_TABLE_CAPACITY },
    table_type: { type: 'enumeration', values: TABLE_TYPES, required: true },
    area: { type: 'enumeration', values: TABLE_AREAS, required: true },
    x: { type: 'number', required: true, min: 0, max: 1000 },
    y: { type: 'number', required: true, min: 0, max: 1000 }
  }
};
const tableUpdateSchema = {
  params: { id: { type: 'text', required: true, minLength: 1, maxLength: 40 } },
  body: {
    seats: { type: 'integer', required: true, min: 1, max: MAX_TABLE_CAPACITY },
    table_type: { type: 'enumeration', values: TABLE_TYPES, required: true },
    area: { type: 'enumeration', values: TABLE_AREAS, required: true },
    x: { type: 'number', required: true, min: 0, max: 1000 },
    y: { type: 'number', required: true, min: 0, max: 1000 },
    expected_updated_at: { type: 'timestamp', required: true }
  }
};
const tableDeleteSchema = {
  params: { id: { type: 'text', required: true, minLength: 1, maxLength: 40 } },
  body: { expected_updated_at: { type: 'timestamp', required: true } }
};
const tableCleanSchema = {
  params: { id: { type: 'text', required: true, minLength: 1, maxLength: 40 } },
  body: {}
};
const staleBookingSchema = {
  params: { id: { type: 'text', required: true, minLength: 1, maxLength: 64 } },
  body: {
    outcome: {
      type: 'enumeration',
      values: ['close_without_charge', 'no_show', 'cancel'],
      required: true
    },
    reason: { type: 'text', required: true, minLength: 10, maxLength: 500 },
    confirm_no_meal: { type: 'boolean', required: true },
    deposit_action: {
      type: 'enumeration',
      values: ['refund', 'forfeit'],
      nullable: true
    },
    deposit_reason: { type: 'text', maxLength: 500 },
    idempotency_key: { type: 'text', required: true, minLength: 1, maxLength: 150 }
  }
};

if (!Number.isSafeInteger(MAX_GUESTS) || MAX_GUESTS < 1
  || MAX_GUESTS > DATABASE_MAX_GUESTS
  || !Number.isSafeInteger(MAX_TABLE_CAPACITY) || MAX_TABLE_CAPACITY < 1
  || MAX_TABLE_CAPACITY > DATABASE_MAX_TABLE_CAPACITY) {
  throw new Error('Reservation and table limits must be positive whole numbers within database limits.');
}

function issue(field, code, message) {
  return { field, code, message };
}

function throwValidation(field, code, message) {
  throw new ValidationError([issue(field, code, message)]);
}

function normalizeReservationPayload(body) {
  return {
    occasion: '',
    preference: '',
    request: '',
    last_correction_reason: '',
    package_override_reason: '',
    ...body
  };
}

function todayInManila() {
  return new Date(Date.now() + (8 * 60 * 60 * 1000)).toISOString().slice(0, 10);
}

function timeToMinutes(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function isWithinReservationHours(value) {
  const minutes = timeToMinutes(value);
  return minutes !== null && minutes >= 600 && minutes + 120 <= 1260;
}

function validateReservationPayload(request, response, next) {
  const body = request.body;
  const total = body.adults + body.senior_pwd_count + body.children;
  const email = String(body.email || '').trim();
  const phone = String(body.phone || '').trim();
  const tableId = body.table_id;
  const packageId = body.package_charge_item_id;
  const packageTierId = body.package_tier_id;
  const packagePaxCount = body.package_pax_count;
  const issues = [];

  if (!RESERVATION_ID_PATTERN.test(body.id || request.params.id || '')) {
    issues.push(issue('body.id', 'INVALID_ID', 'Reservation ID contains unsupported characters.'));
  }
  if (total !== body.guests) {
    issues.push(issue(
      'body.guests',
      'INVALID_GUEST_TOTAL',
      'Guest total must equal adults, Senior/PWD, and children.'
    ));
  }
  if (body.name !== body.name.trim()) {
    issues.push(issue('body.name', 'INVALID_VALUE', 'Reservation name cannot begin or end with spaces.'));
  }
  if (email && !EMAIL_PATTERN.test(email)) {
    issues.push(issue('body.email', 'INVALID_VALUE', 'Enter a valid email address.'));
  }
  if (phone && (phone.replace(/\D/g, '').length < 7 || phone.replace(/\D/g, '').length > 15)) {
    issues.push(issue('body.phone', 'INVALID_VALUE', 'Enter a valid phone number.'));
  }
  if (body.type === 'Reservation' && !email && !phone) {
    issues.push(issue('body.phone', 'REQUIRED_FIELD', 'Enter a phone number or email address.'));
  }
  if (!isWithinReservationHours(body.reservation_time)) {
    issues.push(issue(
      'body.reservation_time',
      'INVALID_TIME',
      'Choose a start time from 10:00 AM through 7:00 PM so the two-hour stay ends by 9:00 PM.'
    ));
  }
  if (tableId !== null && !TABLE_ID_PATTERN.test(tableId)) {
    issues.push(issue('body.table_id', 'INVALID_ID', 'Table ID contains unsupported characters.'));
  }
  if ((packageId === null) !== (packagePaxCount === null)
    || (packageTierId !== null && packageId === null)) {
    issues.push(issue('body.package_charge_item_id', 'INVALID_PACKAGE', 'Select a complete reservation package.'));
  }
  if (packagePaxCount !== null && packagePaxCount > body.guests) {
    issues.push(issue(
      'body.package_pax_count',
      'INVALID_PACKAGE',
      'Package guest count cannot exceed the reservation guest count.'
    ));
  }
  if (body.type === 'Walk-in' && packageId
    && (request.staff.role !== 'Administrator' && request.staff.role !== 'Manager')) {
    issues.push(issue(
      'body.package_charge_item_id',
      'FORBIDDEN',
      'Only Managers and Administrators may apply a package override to a Walk-in.'
    ));
  }
  if (body.type === 'Walk-in' && packageId
    && String(body.package_override_reason || '').trim().length < 10) {
    issues.push(issue(
      'body.package_override_reason',
      'REQUIRED_FIELD',
      'Enter a package override reason between 10 and 500 characters.'
    ));
  }

  if (issues.length) return next(new ValidationError(issues));
  return next();
}

function validateCreateReservation(request, response, next) {
  const body = request.body;
  if (body.type === 'Reservation' && body.status !== 'Pending') {
    return next(new ValidationError([
      issue('body.status', 'INVALID_STATE', 'Reservations must start as Pending.')
    ]));
  }
  if (body.type === 'Walk-in' && !['Pending', 'Seated'].includes(body.status)) {
    return next(new ValidationError([
      issue('body.status', 'INVALID_STATE', 'Walk-ins may start only as Pending or Seated.')
    ]));
  }
  if (body.reservation_date < todayInManila()) {
    return next(new ValidationError([
      issue('body.reservation_date', 'PAST_DATE', 'Reservation date cannot be in the past.')
    ]));
  }
  const nowInManila = new Date(Date.now() + (8 * 60 * 60 * 1000));
  if (!(body.type === 'Walk-in' && body.status === 'Seated')
    && body.reservation_date === todayInManila()
    && timeToMinutes(body.reservation_time) <= nowInManila.getUTCHours() * 60 + nowInManila.getUTCMinutes()) {
    return next(new ValidationError([
      issue('body.reservation_time', 'PAST_TIME', 'Reservation time must be later than the current time.')
    ]));
  }
  if (body.status === 'Seated' && (!body.actual_covers || body.actual_covers < 1)) {
    return next(new ValidationError([
      issue('body.actual_covers', 'INVALID_VALUE', 'Actual covers must be greater than zero when seating a Walk-in.')
    ]));
  }
  return next();
}

const VALID_STATUS_TRANSITIONS = {
  Pending: ['Confirmed', 'Cancelled', 'No-show'],
  Confirmed: ['Seated', 'Cancelled', 'No-show'],
  Seated: ['Completed']
};

function validateReservationUpdate(existing, body, staffRole) {
  const changedStatus = existing.status !== body.status;
  if (changedStatus && !VALID_STATUS_TRANSITIONS[existing.status]?.includes(body.status)) {
    throwValidation(
      'body.status',
      'INVALID_STATE',
      `Invalid reservation status transition from ${existing.status} to ${body.status}.`
    );
  }
  if (existing.table_id !== (body.table_id || null)
    && !ACTIVE_RESERVATION_STATUSES.includes(body.status)) {
    throwValidation('body.table_id', 'INVALID_STATE', 'A table cannot be assigned to a completed or cancelled reservation.');
  }

  const today = todayInManila();
  const pastReservation = existing.reservation_date < today;
  if (pastReservation) {
    if (!['Administrator', 'Manager'].includes(staffRole)) {
      throw new ApiError('Past reservations are read-only for this role.', {
        statusCode: 403,
        code: 'FORBIDDEN'
      });
    }
    const immutableFields = [
      'reservation_date', 'reservation_time', 'guests', 'adults', 'senior_pwd_count',
      'children', 'source', 'status', 'table_id', 'type', 'actual_covers',
      'package_charge_item_id', 'package_tier_id', 'package_pax_count'
    ];
    if (immutableFields.some(field => existing[field] !== (body[field] ?? null))
      || !['name', 'email', 'phone', 'occasion', 'preference', 'request']
        .some(field => (existing[field] || '') !== (body[field] || ''))) {
      throwValidation(
        'body.last_correction_reason',
        'INVALID_HISTORICAL_CORRECTION',
        'Past reservations can only have guest details or notes corrected, with a reason.'
      );
    }
    if (String(body.last_correction_reason || '').trim().length < 10) {
      throwValidation(
        'body.last_correction_reason',
        'REQUIRED_FIELD',
        'Enter a correction reason between 10 and 500 characters.'
      );
    }
    return;
  }

  if (body.reservation_date < today) {
    throwValidation('body.reservation_date', 'PAST_DATE', 'Reservation date cannot be in the past.');
  }
  const dateOrTimeChanged = existing.reservation_date !== body.reservation_date
    || existing.reservation_time !== body.reservation_time;
  if (dateOrTimeChanged && body.reservation_date === today) {
    const nowInManila = new Date(Date.now() + (8 * 60 * 60 * 1000));
    if (timeToMinutes(body.reservation_time) <= nowInManila.getUTCHours() * 60 + nowInManila.getUTCMinutes()) {
      throwValidation('body.reservation_time', 'PAST_TIME', 'Reservation time must be later than the current time.');
    }
  }
  if (body.status === 'Seated' && (!body.actual_covers || body.actual_covers < 1)) {
    throwValidation('body.actual_covers', 'INVALID_VALUE', 'Actual covers must be greater than zero when seating a party.');
  }
}

function mapReservationDatabaseError(error, operation) {
  if (error?.code === '42501') {
    return new ApiError('Your staff role cannot perform this reservation or table action.', {
      statusCode: 403,
      code: 'FORBIDDEN'
    });
  }
  if (error?.code === 'P0002') {
    return new ApiError('The reservation or table was not found.', {
      statusCode: 404,
      code: 'NOT_FOUND'
    });
  }
  if (error?.code === '23505') {
    const message = String(error.message || '').toLowerCase();
    return new ApiError(
      message.includes('duplicate reservation')
        || message.includes('active reservation already exists')
        ? 'An active reservation already exists for this contact at that date and time.'
        : 'The requested table or reservation conflicts with another booking.',
      { statusCode: 409, code: 'RESERVATION_CONFLICT' }
    );
  }
  if (error?.code === '40001') {
    return new ApiError('This record changed in another session. Reload before saving.', {
      statusCode: 409,
      code: 'CONCURRENT_MODIFICATION'
    });
  }
  if (error?.code === '55000') {
    return new ApiError(typeof error.message === 'string'
      ? error.message
      : 'The requested operation conflicts with the current reservation state.', {
      statusCode: 409,
      code: 'INVALID_STATE'
    });
  }
  if (['P0001', '22003', '22007', '22023', '22P02', '23503', '23514'].includes(error?.code)) {
    return new ApiError(
      ['P0001', '22023', '23514'].includes(error.code) && typeof error.message === 'string'
        ? error.message
        : 'The reservation or table request violates a database rule.',
      { statusCode: 422, code: 'VALIDATION_ERROR' }
    );
  }
  console.error(`Reservation/table ${operation} failed.`, error?.code || error?.name || 'unknown_error');
  return new ApiError('The reservation and table service is temporarily unavailable.', {
    statusCode: 502,
    code: 'UPSTREAM_SERVICE_ERROR'
  });
}

function getTableTimeOverlap(existing, date, time) {
  if (existing.reservation_date < date && existing.status === 'Seated' && date === todayInManila()) {
    return true;
  }
  if (existing.reservation_date !== date) return false;
  const existingStart = timeToMinutes(existing.reservation_time);
  const newStart = timeToMinutes(time);
  return existingStart !== null && newStart !== null
    && newStart < existingStart + 120
    && existingStart < newStart + 120;
}

async function assertTableAvailability(request, {
  tableId,
  date,
  time,
  guests,
  reservationId,
  status,
  allowCurrentAssignment = false
}) {
  if (!tableId) return;
  const client = requireServiceClient(request);
  const { data: table, error: tableError } = await client
    .from('restaurant_tables')
    .select('id,seats,status')
    .eq('id', tableId)
    .maybeSingle();
  if (tableError) throw mapReservationDatabaseError(tableError, 'table lookup');
  if (!table) throwValidation('body.table_id', 'NOT_FOUND', 'The selected table does not exist.');
  if (guests > Number(table.seats)) {
    throwValidation('body.table_id', 'TABLE_CAPACITY_EXCEEDED', 'The selected table does not have enough seats.');
  }
  if (!allowCurrentAssignment && table.status === 'Needs cleaning') {
    throw new ApiError('The selected table needs cleaning before it can be assigned.', {
      statusCode: 409,
      code: 'INVALID_STATE'
    });
  }

  const { data: bookings, error: bookingError } = await client
    .from('reservations')
    .select('id,reservation_date,reservation_time,status')
    .eq('table_id', tableId)
    .in('status', ACTIVE_RESERVATION_STATUSES);
  if (bookingError) throw mapReservationDatabaseError(bookingError, 'table availability lookup');
  const conflict = (bookings || []).some(booking => (
    booking.id !== reservationId
      && ACTIVE_RESERVATION_STATUSES.includes(booking.status)
      && getTableTimeOverlap(booking, date, time)
  ));
  if (conflict) {
    throw new ApiError('The selected table already has an overlapping two-hour reservation.', {
      statusCode: 409,
      code: 'RESERVATION_CONFLICT'
    });
  }
}

async function assertCapacityCanBeChanged(request, tableId, seats) {
  const client = requireServiceClient(request);
  const { data: bookings, error } = await client
    .from('reservations')
    .select('id,guests,actual_covers')
    .eq('table_id', tableId)
    .in('status', ACTIVE_RESERVATION_STATUSES)
    .gte('reservation_date', todayInManila());
  if (error) throw mapReservationDatabaseError(error, 'table capacity lookup');
  const oversized = (bookings || []).find(item => Number(item.actual_covers || item.guests) > seats);
  if (oversized) {
    throwValidation(
      'body.seats',
      'TABLE_CAPACITY_EXCEEDED',
      `Capacity cannot be reduced below the active party assigned to this table.`
    );
  }
}

function createReservationRouter({ requireStaff } = {}) {
  const router = express.Router();
  router.use(requireStaff);

  router.post(
    '/',
    requireRoles(...RESERVATION_ROLES),
    validateRequest(reservationCreateSchema),
    validateReservationPayload,
    validateCreateReservation,
    async (request, response) => {
      const body = normalizeReservationPayload(request.body);
      const client = requireServiceClient(request);
      if (body.package_charge_item_id) {
        const { data, error } = await client
          .from('pos_charge_items')
          .select('id')
          .eq('id', body.package_charge_item_id)
          .eq('type', 'package')
          .eq('is_package', true)
          .eq('is_active', true)
          .maybeSingle();
        if (error) throw mapReservationDatabaseError(error, 'package validation');
        if (!data) throwValidation('body.package_charge_item_id', 'INVALID_PACKAGE', 'Select an active reservation package.');
      }
      await assertTableAvailability(request, {
        tableId: body.table_id,
        date: body.reservation_date,
        time: body.reservation_time,
        guests: body.actual_covers || body.guests,
        reservationId: body.id,
        status: body.status
      });
      const { data, error } = await client.rpc('costtrack_api_save_reservation', {
        actor_user_id: request.staff.userId,
        payload: body,
        expected_updated_at: null
      });
      if (error) throw mapReservationDatabaseError(error, 'reservation create');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The reservation service returned an invalid reservation.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(201).json({ reservation: data });
    }
  );

  router.patch(
    '/:id',
    requireRoles(...RESERVATION_ROLES),
    validateRequest(reservationUpdateSchema),
    validateReservationPayload,
    async (request, response) => {
      const { id } = request.params;
      if (!RESERVATION_ID_PATTERN.test(id)) {
        throwValidation('params.id', 'INVALID_ID', 'Reservation ID contains unsupported characters.');
      }
      const client = requireServiceClient(request);
      const { data: existing, error: lookupError } = await client
        .from('reservations')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (lookupError) throw mapReservationDatabaseError(lookupError, 'reservation lookup');
      if (!existing) throw mapReservationDatabaseError({ code: 'P0002' }, 'reservation lookup');
      validateReservationUpdate(existing, request.body, request.staff.role);
      if (ACTIVE_RESERVATION_STATUSES.includes(request.body.status)) {
        await assertTableAvailability(request, {
          tableId: request.body.table_id,
          date: request.body.reservation_date,
          time: request.body.reservation_time,
          guests: request.body.actual_covers || request.body.guests,
          reservationId: id,
          status: request.body.status,
          allowCurrentAssignment: existing.table_id === request.body.table_id
        });
      }
      const payload = { ...normalizeReservationPayload(request.body), id };
      delete payload.expected_updated_at;
      const { data, error } = await client.rpc('costtrack_api_save_reservation', {
        actor_user_id: request.staff.userId,
        payload,
        expected_updated_at: request.body.expected_updated_at
      });
      if (error) throw mapReservationDatabaseError(error, 'reservation update');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The reservation service returned an invalid updated reservation.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ reservation: data });
    }
  );

  router.delete(
    '/:id',
    requireRoles('Administrator', 'Manager'),
    validateRequest(reservationDeleteSchema),
    async (request, response) => {
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_delete_reservation', {
        actor_user_id: request.staff.userId,
        reservation_id_value: request.params.id,
        expected_updated_at: request.body.expected_updated_at
      });
      if (error) throw mapReservationDatabaseError(error, 'reservation delete');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The reservation service returned an invalid delete result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ deleted: data });
    }
  );

  router.post(
    '/:id/resolve-stale-booking',
    requireRoles('Administrator', 'Manager'),
    validateRequest(staleBookingSchema),
    async (request, response) => {
      const { data, error } = await requireServiceClient(request)
        .rpc('costtrack_api_pos_resolve_stale_booking', {
          actor_user_id: request.staff.userId,
          reservation_id_value: request.params.id,
          outcome_value: request.body.outcome,
          reason_value: request.body.reason,
          confirm_no_meal_value: request.body.confirm_no_meal,
          deposit_action_value: request.body.deposit_action || null,
          deposit_reason_value: request.body.deposit_reason || '',
          idempotency_key_value: request.body.idempotency_key
        });
      if (error) throw mapReservationDatabaseError(error, 'stale booking resolution');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The reservation service returned an invalid resolution result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ result: data });
    }
  );

  return router;
}

function createTableRouter({ requireStaff } = {}) {
  const router = express.Router();
  router.use(requireStaff);

  router.post(
    '/',
    requireRoles('Administrator', 'Manager'),
    validateRequest(tableCreateSchema),
    async (request, response) => {
      if (!TABLE_ID_PATTERN.test(request.body.id) || request.body.id !== request.body.id.trim()) {
        throwValidation('body.id', 'INVALID_ID', 'Table ID contains unsupported characters.');
      }
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_save_restaurant_table', {
        actor_user_id: request.staff.userId,
        payload: request.body,
        expected_updated_at: null
      });
      if (error) throw mapReservationDatabaseError(error, 'table create');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The table service returned an invalid table.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(201).json({ table: data });
    }
  );

  router.patch(
    '/:id',
    requireRoles('Administrator', 'Manager'),
    validateRequest(tableUpdateSchema),
    async (request, response) => {
      const { id } = request.params;
      if (!TABLE_ID_PATTERN.test(id) || id !== id.trim()) {
        throwValidation('params.id', 'INVALID_ID', 'Table ID contains unsupported characters.');
      }
      const editable = ['seats', 'table_type', 'area', 'x', 'y']
        .filter(field => request.body[field] !== undefined);
      if (!editable.length) {
        throwValidation('body', 'REQUIRED_FIELD', 'Provide at least one table field to update.');
      }
      if (request.body.seats !== undefined) {
        await assertCapacityCanBeChanged(request, id, request.body.seats);
      }
      const payload = Object.fromEntries(editable.map(field => [field, request.body[field]]));
      payload.id = id;
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_save_restaurant_table', {
        actor_user_id: request.staff.userId,
        payload,
        expected_updated_at: request.body.expected_updated_at
      });
      if (error) throw mapReservationDatabaseError(error, 'table update');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The table service returned an invalid updated table.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ table: data });
    }
  );

  router.delete(
    '/:id',
    requireRoles('Administrator', 'Manager'),
    validateRequest(tableDeleteSchema),
    async (request, response) => {
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_delete_restaurant_table', {
        actor_user_id: request.staff.userId,
        table_id_value: request.params.id,
        expected_updated_at: request.body.expected_updated_at
      });
      if (error) throw mapReservationDatabaseError(error, 'table delete');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The table service returned an invalid delete result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ deleted: data });
    }
  );

  router.post(
    '/:id/clean',
    requireRoles(...RESERVATION_ROLES),
    validateRequest(tableCleanSchema),
    async (request, response) => {
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_mark_table_clean', {
        actor_user_id: request.staff.userId,
        table_id_value: request.params.id
      });
      if (error) throw mapReservationDatabaseError(error, 'table clean');
      if (data !== true) {
        throw new ApiError('The table service returned an invalid cleaning result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ cleaned: true });
    }
  );

  return router;
}

module.exports = {
  createReservationRouter,
  createTableRouter,
  mapReservationDatabaseError,
  isWithinReservationHours
};
