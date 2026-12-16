const express = require('express');
const { ApiError, ValidationError } = require('../errors/api-error');
const { validateRequest } = require('../middleware/validate-request');
const { createRangeRule } = require('../validators');
const { requireRoles } = require('../middleware/require-staff');
const {
  mapOperationalDatabaseError,
  requireServiceClient
} = require('../operations/database-errors');

const MAX_PORTIONS = Number(process.env.PRODUCTION_MAX_PORTIONS || 10000);
const DATABASE_MAX_PORTIONS = 10000;

if (!Number.isSafeInteger(MAX_PORTIONS) || MAX_PORTIONS < 1
  || MAX_PORTIONS > DATABASE_MAX_PORTIONS) {
  throw new Error('Production portion limits must be positive whole numbers within database limits.');
}

const startProductionSchema = {
  body: {
    recipeId: { type: 'id', required: true },
    serviceDate: { type: 'date', required: true },
    batches: {
      type: 'array',
      required: true,
      minItems: 1,
      maxItems: 3,
      items: {
        id: { type: 'id', required: true },
        portions: {
          type: 'integer',
          required: true,
          min: 1,
          max: MAX_PORTIONS,
          message: `Production portions must be a whole number from 1 to ${MAX_PORTIONS}.`,
          rules: [createRangeRule({
            name: 'Production portions',
            min: 1,
            max: MAX_PORTIONS,
            integer: true,
            message: `Production portions must be a whole number from 1 to ${MAX_PORTIONS}.`
          })]
        }
      }
    }
  }
};

const completeProductionSchema = {
  params: { batchId: { type: 'id', required: true } },
  body: {}
};

function validateBatchRequestIds(request, response, next) {
  const ids = request.body.batches.map(batch => batch.id);
  if (new Set(ids).size !== ids.length) {
    return next(new ValidationError([{
      field: 'body.batches',
      code: 'DUPLICATE_ID',
      message: 'Production batch IDs must be unique.'
    }]));
  }
  return next();
}

function createProductionRouter({ requireStaff } = {}) {
  const router = express.Router();
  router.use(requireStaff);

  router.post(
    '/batches',
    requireRoles('Administrator', 'Manager', 'Chef / Kitchen Staff'),
    validateRequest(startProductionSchema),
    validateBatchRequestIds,
    async (request, response) => {
      const { data, error } = await requireServiceClient(request)
        .rpc('costtrack_api_start_production_batches', {
          actor_user_id: request.staff.userId,
          recipe_id_value: request.body.recipeId,
          service_date_value: request.body.serviceDate,
          batch_ids: request.body.batches
        });
      if (error) throw mapOperationalDatabaseError(error, 'Production batch start');
      if (!Array.isArray(data)) {
        throw new ApiError('The production service returned an invalid batch list.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(201).json({ batches: data });
    }
  );

  router.post(
    '/batches/:batchId/complete',
    requireRoles('Administrator', 'Manager', 'Chef / Kitchen Staff'),
    validateRequest(completeProductionSchema),
    async (request, response) => {
      const { data, error } = await requireServiceClient(request)
        .rpc('costtrack_api_complete_production_batch', {
          actor_user_id: request.staff.userId,
          batch_id_value: request.params.batchId
        });
      if (error) throw mapOperationalDatabaseError(error, 'Production batch completion');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The production service returned an invalid completed batch.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ batch: data });
    }
  );

  return router;
}

module.exports = { createProductionRouter };
