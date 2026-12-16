class ApiError extends Error {
  constructor(message, { statusCode = 500, code = 'INTERNAL_SERVER_ERROR', details } = {}) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

class ValidationError extends ApiError {
  constructor(issues, message = 'Request validation failed.') {
    super(message, {
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      details: { issues }
    });
    this.name = 'ValidationError';
  }
}

module.exports = { ApiError, ValidationError };
