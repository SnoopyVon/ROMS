const { ApiError } = require('../errors/api-error');

const VALIDATION_CODES = new Set([
  'P0001', '22003', '22007', '22023', '22P02', '23503', '23514'
]);

function mapOperationalDatabaseError(error, operation) {
  if (error?.code === '42501') {
    return new ApiError('Your staff role cannot perform this action.', {
      statusCode: 403,
      code: 'FORBIDDEN'
    });
  }
  if (error?.code === '23505') {
    return new ApiError('A conflicting operation already exists.', {
      statusCode: 409,
      code: 'CONFLICT'
    });
  }
  if (VALIDATION_CODES.has(error?.code)) {
    const message = ['P0001', '22023', '23514'].includes(error.code)
      && typeof error.message === 'string'
      ? error.message
      : 'The request violates an operational business rule.';
    return new ApiError(message, {
      statusCode: 422,
      code: 'VALIDATION_ERROR'
    });
  }
  console.error(`${operation} failed.`, error?.code || error?.name || 'unknown_error');
  return new ApiError('The operational service is temporarily unavailable.', {
    statusCode: 502,
    code: 'UPSTREAM_SERVICE_ERROR'
  });
}

function requireServiceClient(request) {
  if (!request.serviceClient) {
    throw new ApiError('The operational write service is not configured.', {
      statusCode: 503,
      code: 'UPSTREAM_SERVICE_UNAVAILABLE'
    });
  }
  return request.serviceClient;
}

module.exports = { mapOperationalDatabaseError, requireServiceClient };
