const express = require('express');
const { ApiError, ValidationError } = require('../errors/api-error');
const { validateRequest } = require('../middleware/validate-request');
const { createPrecisionRule, createRangeRule } = require('../validators');
const { requireRoles } = require('../middleware/require-staff');
const {
  mapOperationalDatabaseError,
  requireServiceClient
} = require('../operations/database-errors');

const MAX_WASTE_QUANTITY = Number(process.env.WASTE_MAX_QUANTITY || 1000000);
const DATABASE_MAX_WASTE_QUANTITY = 1000000;
const WASTE_REASONS = [
  'Expired', 'Spoiled', 'Burned', 'Over-preparation', 'Spillage',
  'Dropped / contaminated', 'Prep trim', 'Other'
];
const PREPARED_WASTE_REASONS = [
  'Leftover after service', 'Unsold prepared food', 'Over-production',
  'Expired prepared food', 'Burned', 'Contaminated', 'Other'
];

if (!Number.isFinite(MAX_WASTE_QUANTITY) || MAX_WASTE_QUANTITY <= 0
  || MAX_WASTE_QUANTITY > DATABASE_MAX_WASTE_QUANTITY) {
  throw new Error('Waste quantity limits must be positive and within database limits.');
}

function quantityField(name) {
  return {
    type: 'number',
    required: true,
    min: 0,
    max: MAX_WASTE_QUANTITY,
    rules: [
      createRangeRule({
        name,
        min: 0.0001,
        max: MAX_WASTE_QUANTITY,
        message: `${name} must be greater than zero and no more than ${MAX_WASTE_QUANTITY}.`
      }),
      createPrecisionRule({
        name,
        decimalPlaces: 4,
        message: `${name} may have no more than 4 decimal places.`
      })
    ]
  };
}

const ingredientWasteSchema = {
  body: {
    id: { type: 'id', required: true },
    ingredientId: { type: 'id', required: true },
    quantity: quantityField('Waste quantity'),
    reason: { type: 'enumeration', values: WASTE_REASONS, required: true },
    productionLogId: { type: 'id', nullable: true },
    notes: { type: 'text', maxLength: 500 }
  }
};

const preparedWasteSchema = {
  body: {
    id: { type: 'id', required: true },
    dishName: { type: 'text', required: true, minLength: 1, maxLength: 200 },
    productionBatchId: { type: 'id', nullable: true },
    quantity: quantityField('Wasted portions'),
    reason: { type: 'enumeration', values: PREPARED_WASTE_REASONS, required: true },
    date: { type: 'date', required: true },
    notes: { type: 'text', maxLength: 500 }
  }
};

function todayInManila() {
  return new Date(Date.now() + (8 * 60 * 60 * 1000)).toISOString().slice(0, 10);
}

function validatePreparedWasteDate(request, response, next) {
  if (request.body.date > todayInManila()) {
    return next(new ValidationError([{
      field: 'body.date',
      code: 'FUTURE_DATE',
      message: 'Waste date cannot be in the future.'
    }]));
  }
  return next();
}

function validateOtherWasteNotes(request, response, next) {
  if (request.body.reason === 'Other' && !request.body.notes?.trim()) {
    return next(new ValidationError([{
      field: 'body.notes',
      code: 'REQUIRED_FIELD',
      message: 'Add a short explanation when the waste reason is Other.'
    }]));
  }
  return next();
}

function createWasteRouter({ requireStaff } = {}) {
  const router = express.Router();
  router.use(requireStaff);

  router.post(
    '/ingredients',
    requireRoles('Administrator', 'Manager', 'Chef / Kitchen Staff'),
    validateRequest(ingredientWasteSchema),
    validateOtherWasteNotes,
    async (request, response) => {
      const { data, error } = await requireServiceClient(request)
        .rpc('costtrack_api_log_waste', {
          actor_user_id: request.staff.userId,
          payload: {
            id: request.body.id,
            ingredient_id: request.body.ingredientId,
            quantity: request.body.quantity,
            reason: request.body.reason,
            production_log_id: request.body.productionLogId || null,
            notes: request.body.notes || ''
          }
        });
      if (error) throw mapOperationalDatabaseError(error, 'Ingredient waste record');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The waste service returned an invalid ingredient waste record.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(201).json({ waste: data });
    }
  );

  router.post(
    '/prepared-food',
    requireRoles('Administrator', 'Manager', 'Chef / Kitchen Staff'),
    validateRequest(preparedWasteSchema),
    validateOtherWasteNotes,
    validatePreparedWasteDate,
    async (request, response) => {
      const { data, error } = await requireServiceClient(request)
        .rpc('costtrack_api_log_prepared_food_waste', {
          actor_user_id: request.staff.userId,
          payload: {
            id: request.body.id,
            dish_name: request.body.dishName,
            production_batch_id: request.body.productionBatchId || null,
            quantity: request.body.quantity,
            reason: request.body.reason,
            waste_date: request.body.date,
            notes: request.body.notes || ''
          }
        });
      if (error) throw mapOperationalDatabaseError(error, 'Prepared-food waste record');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The waste service returned an invalid prepared-food waste record.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(201).json({ waste: data });
    }
  );

  return router;
}

module.exports = { createWasteRouter };
