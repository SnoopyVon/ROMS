const crypto = require('node:crypto');
const express = require('express');
const { ApiError, ValidationError } = require('../errors/api-error');
const { validateRequest } = require('../middleware/validate-request');
const { createPrecisionRule, createRangeRule } = require('../validators');
const { requireRoles } = require('../middleware/require-staff');
const { requireServiceClient } = require('../operations/database-errors');

const MAX_QUANTITY = Number(process.env.INVENTORY_MAX_QUANTITY || 1000000);
const MAX_UNIT_COST = Number(process.env.INVENTORY_MAX_UNIT_COST || 1000000000);
const DATABASE_MAX_QUANTITY = 1000000;
const DATABASE_MAX_UNIT_COST = 1000000000;
const MAX_PRODUCT_NAME_LENGTH = 200;
const PRODUCT_NAME_PATTERN = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} &'().,+/-]*$/u;
const SAFE_LINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const DATABASE_VALIDATION_CODES = new Set([
  'P0001', '22003', '22007', '22023', '22P02', '23503', '23514'
]);

if (!Number.isFinite(MAX_QUANTITY) || MAX_QUANTITY <= 0
  || MAX_QUANTITY > DATABASE_MAX_QUANTITY
  || !Number.isFinite(MAX_UNIT_COST) || MAX_UNIT_COST <= 0
  || MAX_UNIT_COST > DATABASE_MAX_UNIT_COST) {
  throw new Error('Inventory value limits must be positive finite numbers within database limits.');
}

const productFields = {
  name: {
    type: 'text',
    required: true,
    minLength: 1,
    maxLength: MAX_PRODUCT_NAME_LENGTH,
    message: 'Product name is required and must be 1 to 200 characters.',
    rules: [{
      code: 'INVALID_PRODUCT_NAME',
      message: 'Product name contains unsupported characters.',
      validate: value => value === value.trim() && PRODUCT_NAME_PATTERN.test(value)
    }]
  },
  category: { type: 'text', required: true, minLength: 1, maxLength: 200 },
  unit: { type: 'text', required: true, minLength: 1, maxLength: 40 },
  minimum: {
    type: 'number',
    required: true,
    min: 0,
    max: MAX_QUANTITY,
    rules: [createRangeRule({
      name: 'Minimum stock',
      min: 0,
      max: MAX_QUANTITY,
      message: `Minimum stock must be between 0 and ${MAX_QUANTITY}.`
    })]
  },
  preferredSupplier: { type: 'text', maxLength: 200 },
  trackExpiry: { type: 'boolean' },
  shelfLifeDays: { type: 'integer', min: 1, max: 3650, nullable: true },
  notes: { type: 'text', maxLength: 1000 }
};

const productCreateSchema = {
  params: {},
  body: {
    id: { type: 'id', required: true },
    ...productFields
  }
};
const productUpdateSchema = {
  params: { id: { type: 'id', required: true } },
  body: {
    ...productFields,
    expectedUpdatedAt: { type: 'timestamp', required: true }
  }
};
const deliverySchema = {
  body: {
    supplierName: { type: 'text', required: true, minLength: 1, maxLength: 200 },
    invoiceNumber: { type: 'text', maxLength: 100 },
    invoiceDate: { type: 'date', required: true },
    receivedDate: { type: 'date', required: true },
    note: { type: 'text', maxLength: 500 },
    lines: {
      type: 'array',
      required: true,
      minItems: 1,
      maxItems: 50,
      items: {
        id: {
          type: 'text',
          required: true,
          minLength: 1,
          maxLength: 100,
          rules: [{
            code: 'INVALID_ID',
            message: 'Delivery line ID contains unsupported characters.',
            validate: value => SAFE_LINE_ID_PATTERN.test(value)
          }]
        },
        ingredientId: { type: 'id', required: true },
        quantity: {
          type: 'number',
          required: true,
          min: 0,
          max: MAX_QUANTITY,
          rules: [
            createRangeRule({
              name: 'Batch quantity',
              min: 0.0001,
              max: MAX_QUANTITY,
              message: `Batch quantity must be greater than zero and no more than ${MAX_QUANTITY}.`
            }),
            createPrecisionRule({
              name: 'Batch quantity',
              decimalPlaces: 4,
              message: 'Batch quantity may have no more than 4 decimal places.'
            })
          ]
        },
        unitCost: {
          type: 'number',
          required: true,
          min: 0,
          max: MAX_UNIT_COST,
          rules: [createPrecisionRule({
            name: 'Unit cost',
            decimalPlaces: 6,
            message: 'Unit cost may have no more than 6 decimal places.'
          })]
        },
        batchCode: { type: 'text', maxLength: 100, nullable: true },
        expirationDate: { type: 'date', nullable: true }
      }
    }
  }
};
const adjustmentSchema = {
  body: {
    id: { type: 'id' },
    ingredientId: { type: 'id', required: true },
    actual: {
      type: 'number',
      required: true,
      min: 0,
      max: MAX_QUANTITY,
      rules: [createPrecisionRule({
        name: 'Counted stock',
        decimalPlaces: 4,
        message: 'Counted stock may have no more than 4 decimal places.'
      })]
    },
    countDate: { type: 'date' }
  }
};
const lifecycleSchema = {
  params: { id: { type: 'id', required: true } },
  body: {
    action: {
      type: 'enumeration',
      values: ['inspect', 'deactivate', 'reactivate', 'delete'],
      required: true
    },
    reason: { type: 'text', maxLength: 500 }
  }
};

function validationIssue(field, code, message) {
  return { field, code, message };
}

function validateDeliveryRules(request, response, next) {
  const { invoiceDate, receivedDate, lines } = request.body;
  const issues = [];
  const today = new Date().toISOString().slice(0, 10);
  if (invoiceDate > today) {
    issues.push(validationIssue('body.invoiceDate', 'FUTURE_DATE', 'Invoice date cannot be in the future.'));
  }
  if (receivedDate > today) {
    issues.push(validationIssue('body.receivedDate', 'FUTURE_DATE', 'Received date cannot be in the future.'));
  }
  if (receivedDate > invoiceDate) {
    issues.push(validationIssue('body.receivedDate', 'INVALID_DATE_ORDER', 'Received date cannot be after the invoice date.'));
  }
  const lineIds = new Set();
  lines.forEach((line, index) => {
    if (lineIds.has(line.id)) {
      issues.push(validationIssue(`body.lines.${index}.id`, 'DUPLICATE_ID', 'Delivery line IDs must be unique.'));
    }
    lineIds.add(line.id);
    if (line.expirationDate && line.expirationDate < receivedDate) {
      issues.push(validationIssue(
        `body.lines.${index}.expirationDate`,
        'INVALID_DATE_ORDER',
        'Expiration date cannot be before the received date.'
      ));
    }
  });
  if (issues.length) return next(new ValidationError(issues));
  return next();
}

function validateAdjustmentDate(request, response, next) {
  const countDate = request.body.countDate;
  if (countDate && countDate > new Date().toISOString().slice(0, 10)) {
    return next(new ValidationError([
      validationIssue('body.countDate', 'FUTURE_DATE', 'Count date cannot be in the future.')
    ]));
  }
  return next();
}

function toProductRpcPayload(body, id) {
  const payload = {
    id,
    name: body.name,
    category: body.category,
    unit: body.unit,
    minimum: body.minimum
  };
  if (body.preferredSupplier !== undefined) payload.preferred_supplier = body.preferredSupplier;
  if (body.trackExpiry !== undefined) payload.track_expiry = body.trackExpiry;
  if (body.shelfLifeDays !== undefined) {
    payload.shelf_life_days = body.trackExpiry === true ? body.shelfLifeDays : null;
  }
  if (body.notes !== undefined) payload.notes = body.notes;
  return payload;
}

function toDeliveryRpcPayload(body) {
  return {
    supplier_name: body.supplierName,
    invoice_number: body.invoiceNumber || null,
    invoice_date: body.invoiceDate,
    received_date: body.receivedDate,
    note: body.note || '',
    lines: body.lines.map(line => ({
      id: line.id,
      ingredient_id: line.ingredientId,
      quantity: line.quantity,
      unit_cost: line.unitCost,
      batch_code: line.batchCode || null,
      expiration_date: line.expirationDate || null
    }))
  };
}

function mapDatabaseError(error, operation) {
  if (error?.code === '42501') {
    return new ApiError('Your staff role cannot perform this inventory action.', {
      statusCode: 403,
      code: 'FORBIDDEN'
    });
  }
  if (error?.code === '40001') {
    return new ApiError('This product changed in another session. Reload before saving.', {
      statusCode: 409,
      code: 'CONCURRENT_MODIFICATION'
    });
  }
  if (error?.code === '23505') {
    return new ApiError('A conflicting inventory record already exists.', {
      statusCode: 409,
      code: 'CONFLICT'
    });
  }
  if (DATABASE_VALIDATION_CODES.has(error?.code)) {
    return new ApiError(error.code === 'P0001' && typeof error.message === 'string'
      ? error.message
      : 'The inventory request violates a database rule.', {
      statusCode: 422,
      code: 'VALIDATION_ERROR'
    });
  }
  console.error(`Inventory ${operation} failed.`, error?.code || error?.name || 'unknown_error');
  return new ApiError('The inventory service is temporarily unavailable.', {
    statusCode: 502,
    code: 'UPSTREAM_SERVICE_ERROR'
  });
}

async function assertActiveProductReferences(client, category, unit) {
  const [categories, units] = await Promise.all([
    client.from('product_categories').select('name').eq('is_active', true),
    client.from('units').select('abbreviation').eq('is_active', true)
  ]);
  if (categories.error || units.error) {
    throw mapDatabaseError(categories.error || units.error, 'catalog validation');
  }
  if (!(categories.data || []).some(item => item.name.toLowerCase() === category.toLowerCase())) {
    throw new ValidationError([
      validationIssue('body.category', 'INVALID_ENUMERATION', 'Select an active product category.')
    ]);
  }
  if (!(units.data || []).some(item => item.abbreviation.toLowerCase() === unit.toLowerCase())) {
    throw new ValidationError([
      validationIssue('body.unit', 'INVALID_ENUMERATION', 'Select an active stocking unit.')
    ]);
  }
}

function createInventoryRouter({ requireStaff } = {}) {
  const router = express.Router();
  router.use(requireStaff);

  router.post(
    '/products',
    requireRoles('Administrator'),
    validateRequest(productCreateSchema),
    async (request, response) => {
      await assertActiveProductReferences(request.supabase, request.body.category, request.body.unit);
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_save_product', {
        actor_user_id: request.staff.userId,
        payload: toProductRpcPayload(request.body, request.body.id),
        expected_updated_at: null
      });
      if (error) throw mapDatabaseError(error, 'product create');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The inventory service returned an invalid product.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(201).json({ product: data });
    }
  );

  router.patch(
    '/products/:id',
    requireRoles('Administrator'),
    validateRequest(productUpdateSchema),
    async (request, response) => {
      await assertActiveProductReferences(request.supabase, request.body.category, request.body.unit);
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_save_product', {
        actor_user_id: request.staff.userId,
        payload: toProductRpcPayload(request.body, request.params.id),
        expected_updated_at: request.body.expectedUpdatedAt
      });
      if (error) throw mapDatabaseError(error, 'product update');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The inventory service returned an invalid product.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ product: data });
    }
  );

  router.post(
    '/products/:id/lifecycle',
    requireRoles('Administrator'),
    validateRequest(lifecycleSchema),
    async (request, response) => {
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_product_lifecycle', {
        actor_user_id: request.staff.userId,
        action_value: request.body.action,
        product_id_value: request.params.id,
        reason_value: request.body.reason || null
      });
      if (error) throw mapDatabaseError(error, 'product lifecycle');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The inventory service returned an invalid lifecycle result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ result: data });
    }
  );

  router.post(
    '/receiving',
    requireRoles('Administrator', 'Manager', 'Inventory Clerk'),
    validateRequest(deliverySchema),
    validateDeliveryRules,
    async (request, response) => {
      const { data, error } = await requireServiceClient(request).rpc('costtrack_api_receive_delivery', {
        actor_user_id: request.staff.userId,
        payload: toDeliveryRpcPayload(request.body)
      });
      if (error) throw mapDatabaseError(error, 'receiving');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new ApiError('The inventory service returned an invalid receipt.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(201).json({ receipt: data });
    }
  );

  router.post(
    '/adjustments',
    requireRoles('Administrator', 'Inventory Clerk'),
    validateRequest(adjustmentSchema),
    validateAdjustmentDate,
    async (request, response) => {
      const rpcArgs = {
        actor_user_id: request.staff.userId,
        count_id: request.body.id || `ADJ-${crypto.randomUUID()}`,
        ingredient_id_value: request.body.ingredientId,
        actual_value: request.body.actual
      };
      if (request.body.countDate) rpcArgs.count_date_value = request.body.countDate;
      const { data, error } = await requireServiceClient(request)
        .rpc('costtrack_api_record_stock_count', rpcArgs);
      if (error) throw mapDatabaseError(error, 'stock adjustment');
      return response.status(201).json({ adjustment: data });
    }
  );

  router.get(
    '/batches',
    requireRoles('Administrator', 'Manager', 'Inventory Clerk', 'Chef / Kitchen Staff'),
    async (request, response) => {
      const { data, error } = await request.supabase
        .from('inventory_batches')
        .select('id,product_id,batch_code,quantity_remaining,expiration_date,received_date,status,created_at,updated_at')
        .order('received_date', { ascending: false });
      if (error) throw mapDatabaseError(error, 'batch lookup');
      if (!Array.isArray(data)) {
        throw new ApiError('The inventory service returned an invalid batch list.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ batches: data });
    }
  );

  return router;
}

module.exports = {
  createInventoryRouter,
  mapDatabaseError,
  toDeliveryRpcPayload,
  toProductRpcPayload
};
