const express = require('express');
const { ApiError, ValidationError } = require('../errors/api-error');
const { validateRequest } = require('../middleware/validate-request');
const { requireRoles } = require('../middleware/require-staff');
const { createPrecisionRule } = require('../validators');
const { requireServiceClient } = require('../operations/database-errors');

const POS_DATABASE_MAX_AMOUNT = 9999999999.99;
const MAX_POS_AMOUNT = Number(process.env.POS_MAX_CURRENCY_AMOUNT || POS_DATABASE_MAX_AMOUNT);
const DATABASE_MAX_GUESTS = 1000;
const DATABASE_MAX_EXTRA_QUANTITY = 10000;
const POS_ROLES = ['Administrator', 'Manager', 'Receptionist'];
const EMAIL_PATTERN = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;

if (!Number.isFinite(MAX_POS_AMOUNT) || MAX_POS_AMOUNT <= 0
  || MAX_POS_AMOUNT > POS_DATABASE_MAX_AMOUNT) {
  throw new Error('POS currency limits must be positive finite values within the database limit.');
}

function currencyField(min = 0) {
  return {
    type: 'currency',
    required: true,
    min,
    max: MAX_POS_AMOUNT,
    rules: [createPrecisionRule({
      name: 'Money amount',
      decimalPlaces: 2,
      message: 'Money amounts may have no more than two decimal places.'
    })]
  };
}

const shiftOpenSchema = {
  body: {
    openingCash: currencyField(),
    notes: { type: 'text', maxLength: 500 }
  }
};

const shiftCloseSchema = {
  params: { shiftId: { type: 'id', required: true } },
  body: {
    countedCash: currencyField(),
    notes: { type: 'text', maxLength: 500 }
  }
};

const cashMovementSchema = {
  params: { shiftId: { type: 'id', required: true } },
  body: {
    movementType: { type: 'enumeration', values: ['paid_in', 'paid_out'], required: true },
    amount: currencyField(0.01),
    reason: { type: 'text', required: true, minLength: 1, maxLength: 500 },
    idempotencyKey: { type: 'text', required: true, minLength: 1, maxLength: 200 }
  }
};

const billSaveSchema = {
  body: {
    billId: { type: 'id', required: true, nullable: true },
    customerName: { type: 'text', required: true, minLength: 1, maxLength: 160 },
    notes: { type: 'text', maxLength: 1000 },
    reservationId: { type: 'id', required: true, nullable: true },
    adultCount: {
      type: 'integer', required: true, min: 0, max: DATABASE_MAX_GUESTS
    },
    seniorCount: {
      type: 'integer', required: true, min: 0, max: DATABASE_MAX_GUESTS
    },
    kidsCount: {
      type: 'integer', required: true, min: 0, max: DATABASE_MAX_GUESTS
    },
    compedCount: {
      type: 'integer', required: true, min: 0, max: DATABASE_MAX_GUESTS
    },
    discountId: { type: 'id', required: true, nullable: true },
    discountReason: { type: 'text', maxLength: 500 },
    extraLines: {
      type: 'array',
      required: true,
      maxItems: 100,
      items: {
        line_id: { type: 'id', required: true, nullable: true },
        charge_item_id: { type: 'id', required: true, nullable: true },
        quantity: {
          type: 'number',
          required: true,
          min: 0.01,
          max: DATABASE_MAX_EXTRA_QUANTITY,
          rules: [createPrecisionRule({
            name: 'Extra charge quantity',
            decimalPlaces: 2,
            message: 'Extra charge quantity may have no more than two decimal places.'
          })]
        }
      }
    },
    idempotencyKey: { type: 'text', required: true, nullable: true, maxLength: 200 },
    tableId: { type: 'id', required: true, nullable: true },
    chargeExtraPax: { type: 'boolean', required: true }
  }
};

const billCloseSchema = {
  params: { billId: { type: 'id', required: true } },
  body: {
    tenderedAmount: currencyField(),
    idempotencyKey: { type: 'text', required: true, minLength: 1, maxLength: 200 }
  }
};

const billVoidRequestSchema = {
  params: { billId: { type: 'id', required: true } },
  body: {
    reason: { type: 'text', required: true, minLength: 1, maxLength: 500 }
  }
};

const billApprovalSchema = {
  params: { approvalId: { type: 'id', required: true } },
  body: {
    decision: { type: 'enumeration', values: ['approve', 'reject'], required: true },
    reason: { type: 'text', maxLength: 500 }
  }
};

const walkInSchema = {
  body: {
    customerName: { type: 'text', required: true, minLength: 1, maxLength: 160 },
    phone: { type: 'text', maxLength: 40 },
    email: { type: 'text', maxLength: 254 },
    date: { type: 'date', required: true },
    time: { type: 'time', required: true },
    tableId: { type: 'id', required: true },
    adultCount: { type: 'integer', required: true, min: 0, max: DATABASE_MAX_GUESTS },
    seniorCount: { type: 'integer', required: true, min: 0, max: DATABASE_MAX_GUESTS },
    kidsCount: { type: 'integer', required: true, min: 0, max: DATABASE_MAX_GUESTS },
    notes: { type: 'text', maxLength: 2000 },
    idempotencyKey: { type: 'text', required: true, minLength: 1, maxLength: 150 }
  }
};

function issue(field, code, message) {
  return { field, code, message };
}

function validateBillRules(request, response, next) {
  const { body } = request;
  const issues = [];
  const countsTotal = body.adultCount + body.seniorCount + body.kidsCount + body.compedCount;
  if (countsTotal > DATABASE_MAX_GUESTS) {
    issues.push(issue(
      'body.adultCount',
      'BUSINESS_RULE_VIOLATION',
      `Guest counts must total no more than ${DATABASE_MAX_GUESTS}.`
    ));
  }
  if (countsTotal === 0 && body.extraLines.length === 0) {
    issues.push(issue(
      'body.adultCount',
      'BUSINESS_RULE_VIOLATION',
      'A bill must include at least one guest or extra charge.'
    ));
  }
  if (body.billId === null && !body.idempotencyKey?.trim()) {
    issues.push(issue(
      'body.idempotencyKey',
      'REQUIRED_FIELD',
      'A create idempotency key is required.'
    ));
  }
  if (body.discountId !== null && !body.discountReason?.trim()) {
    issues.push(issue(
      'body.discountReason',
      'REQUIRED_FIELD',
      'A reason is required when a discount is selected.'
    ));
  }
  const lineIds = new Set();
  body.extraLines.forEach((line, index) => {
    if (line.line_id === null && line.charge_item_id === null) {
      issues.push(issue(
        `body.extraLines.${index}.charge_item_id`,
        'REQUIRED_FIELD',
        'Choose an extra charge for every new line.'
      ));
    }
    if (line.line_id && lineIds.has(line.line_id)) {
      issues.push(issue(
        `body.extraLines.${index}.line_id`,
        'DUPLICATE_ID',
        'Extra charge line IDs must be unique.'
      ));
    }
    if (line.line_id) lineIds.add(line.line_id);
  });
  if (issues.length) return next(new ValidationError(issues));
  return next();
}

function validateBillApproval(request, response, next) {
  if (request.body.decision === 'reject' && !request.body.reason?.trim()) {
    return next(new ValidationError([
      issue('body.reason', 'REQUIRED_FIELD', 'A reason is required when rejecting an approval.')
    ]));
  }
  return next();
}

function validateWalkIn(request, response, next) {
  const { body } = request;
  const issues = [];
  const total = body.adultCount + body.seniorCount + body.kidsCount;
  if (total < 1 || total > DATABASE_MAX_GUESTS) {
    issues.push(issue(
      'body.adultCount',
      'BUSINESS_RULE_VIOLATION',
      `Walk-in guests must total from 1 to ${DATABASE_MAX_GUESTS}.`
    ));
  }
  if (body.email && !EMAIL_PATTERN.test(body.email)) {
    issues.push(issue('body.email', 'INVALID_VALUE', 'Enter a valid email address.'));
  }
  if (body.phone && (body.phone.replace(/\D/g, '').length < 7
    || body.phone.replace(/\D/g, '').length > 15)) {
    issues.push(issue('body.phone', 'INVALID_VALUE', 'Enter a valid phone number.'));
  }
  if (issues.length) return next(new ValidationError(issues));
  return next();
}

function mapPosDatabaseError(error, operation) {
  if (error?.code === '42501') {
    return new ApiError('Your staff role cannot perform this POS action.', {
      statusCode: 403,
      code: 'FORBIDDEN'
    });
  }
  if (error?.code === 'P0002') {
    return new ApiError(typeof error.message === 'string' ? error.message : 'The POS record was not found.', {
      statusCode: 404,
      code: 'NOT_FOUND'
    });
  }
  if (error?.code === '23505' || error?.code === '40001' || error?.code === '55000') {
    return new ApiError(
      ['55000'].includes(error.code) && typeof error.message === 'string'
        ? error.message
        : 'The POS operation conflicts with the current transaction state.',
      {
        statusCode: 409,
        code: error.code === '55000' ? 'INVALID_STATE' : 'CONFLICT'
      }
    );
  }
  if (['P0001', '22003', '22007', '22023', '22P02', '23503', '23514'].includes(error?.code)) {
    return new ApiError(
      ['P0001', '22023', '23514'].includes(error.code) && typeof error.message === 'string'
        ? error.message
        : 'The POS request violates a database rule.',
      { statusCode: 422, code: 'VALIDATION_ERROR' }
    );
  }
  console.error(`POS ${operation} failed.`, error?.code || error?.name || 'unknown_error');
  return new ApiError('The POS service is temporarily unavailable.', {
    statusCode: 502,
    code: 'UPSTREAM_SERVICE_ERROR'
  });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createPosRouter({ requireStaff } = {}) {
  const router = express.Router();
  router.use(requireStaff);

  router.post('/shifts', requireRoles(...POS_ROLES), validateRequest(shiftOpenSchema), async (request, response) => {
    const { data, error } = await requireServiceClient(request).rpc('costtrack_api_pos_open_shift', {
      actor_user_id: request.staff.userId,
      opening_cash: request.body.openingCash,
      notes_value: request.body.notes || ''
    });
    if (error) throw mapPosDatabaseError(error, 'shift open');
    if (!isRecord(data) || !isRecord(data.shift)) {
      throw new ApiError('The POS service returned an invalid opened shift.', {
        statusCode: 502,
        code: 'UPSTREAM_INVALID_RESPONSE'
      });
    }
    return response.status(201).json(data);
  });

  router.post(
    '/shifts/:shiftId/close',
    requireRoles(...POS_ROLES),
    validateRequest(shiftCloseSchema),
    async (request, response) => {
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_pos_close_shift', {
        actor_user_id: request.staff.userId,
        shift_id_value: request.params.shiftId,
        counted_cash: request.body.countedCash,
        notes_value: request.body.notes || ''
      });
      if (error) throw mapPosDatabaseError(error, 'shift close');
      if (!isRecord(data) || !isRecord(data.shift)) {
        throw new ApiError('The POS service returned an invalid shift-close result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json(data);
    }
  );

  router.post(
    '/shifts/:shiftId/cash-movements',
    requireRoles(...POS_ROLES),
    validateRequest(cashMovementSchema),
    async (request, response) => {
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_pos_record_cash_movement', {
        actor_user_id: request.staff.userId,
        shift_id_value: request.params.shiftId,
        movement_type_value: request.body.movementType,
        amount_value: request.body.amount,
        reason_value: request.body.reason,
        idempotency_key_value: request.body.idempotencyKey
      });
      if (error) throw mapPosDatabaseError(error, 'cash movement');
      if (!isRecord(data) || !isRecord(data.movement)) {
        throw new ApiError('The POS service returned an invalid cash movement.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(201).json(data);
    }
  );

  router.post(
    '/bills',
    requireRoles(...POS_ROLES),
    validateRequest(billSaveSchema),
    validateBillRules,
    async (request, response) => {
      const body = request.body;
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_pos_save_bill', {
        actor_user_id: request.staff.userId,
        payload: {
          bill_id: body.billId,
          customer_name: body.customerName,
          notes: body.notes || '',
          reservation_id: body.reservationId,
          adult_count: body.adultCount,
          senior_count: body.seniorCount,
          kids_count: body.kidsCount,
          comped_count: body.compedCount,
          discount_id: body.discountId,
          discount_reason: body.discountReason || '',
          extra_lines: body.extraLines,
          idempotency_key: body.idempotencyKey,
          table_id: body.tableId,
          charge_extra_pax: body.chargeExtraPax
        }
      });
      if (error) throw mapPosDatabaseError(error, 'bill save');
      if (!isRecord(data) || !isRecord(data.bill) || !Array.isArray(data.lines)) {
        throw new ApiError('The POS service returned an invalid saved bill.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(body.billId === null ? 201 : 200).json(data);
    }
  );

  router.post(
    '/bills/:billId/close',
    requireRoles(...POS_ROLES),
    validateRequest(billCloseSchema),
    async (request, response) => {
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_pos_close_bill', {
        actor_user_id: request.staff.userId,
        bill_id_value: request.params.billId,
        tendered_amount: request.body.tenderedAmount,
        idempotency_key_value: request.body.idempotencyKey
      });
      if (error) throw mapPosDatabaseError(error, 'bill close');
      if (!isRecord(data) || !isRecord(data.bill)) {
        throw new ApiError('The POS service returned an invalid bill-close result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json(data);
    }
  );

  router.post(
    '/bills/:billId/void-requests',
    requireRoles(...POS_ROLES),
    validateRequest(billVoidRequestSchema),
    async (request, response) => {
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_pos_request_bill_void', {
        actor_user_id: request.staff.userId,
        bill_id_value: request.params.billId,
        reason_value: request.body.reason
      });
      if (error) throw mapPosDatabaseError(error, 'bill void request');
      if (!isRecord(data) || !isRecord(data.approval) || !isRecord(data.bill)) {
        throw new ApiError('The POS service returned an invalid void-request result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json(data);
    }
  );

  router.post(
    '/approvals/:approvalId/decision',
    requireRoles('Administrator', 'Manager'),
    validateRequest(billApprovalSchema),
    validateBillApproval,
    async (request, response) => {
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_pos_decide_bill_approval', {
        actor_user_id: request.staff.userId,
        approval_id_value: request.params.approvalId,
        decision_value: request.body.decision,
        decision_reason_value: request.body.reason || ''
      });
      if (error) throw mapPosDatabaseError(error, 'bill approval');
      if (!isRecord(data) || !isRecord(data.approval) || !isRecord(data.bill)) {
        throw new ApiError('The POS service returned an invalid approval result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json(data);
    }
  );

  router.post(
    '/walk-ins',
    requireRoles(...POS_ROLES),
    validateRequest(walkInSchema),
    validateWalkIn,
    async (request, response) => {
      const body = request.body;
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_pos_seat_and_open_walkin', {
        actor_user_id: request.staff.userId,
        payload: {
          customer_name: body.customerName,
          phone: body.phone || '',
          email: body.email || '',
          reservation_date: body.date,
          reservation_time: body.time,
          table_id: body.tableId,
          adult_count: body.adultCount,
          senior_count: body.seniorCount,
          kids_count: body.kidsCount,
          notes: body.notes || '',
          idempotency_key: body.idempotencyKey
        }
      });
      if (error) throw mapPosDatabaseError(error, 'Walk-in bill');
      if (!isRecord(data) || !isRecord(data.reservation)
        || !isRecord(data.bill) || !Array.isArray(data.lines)) {
        throw new ApiError('The POS service returned an invalid Walk-in result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(201).json(data);
    }
  );

  return router;
}

module.exports = { createPosRouter, mapPosDatabaseError };
