const { ApiError } = require('./api-error');

function normalizeApiError(error) {
  if (error instanceof ApiError) return error;

  if (error?.type === 'entity.too.large') {
    return new ApiError('The request body is too large.', {
      statusCode: 413,
      code: 'REQUEST_TOO_LARGE'
    });
  }
  if (error?.type === 'entity.parse.failed'
    || (error instanceof SyntaxError && Object.prototype.hasOwnProperty.call(error, 'body'))) {
    return new ApiError('Request body must be valid JSON.', {
      statusCode: 400,
      code: 'MALFORMED_JSON'
    });
  }
  if (error?.type === 'request.aborted') {
    return new ApiError('The request body was not received completely.', {
      statusCode: 400,
      code: 'REQUEST_ABORTED'
    });
  }
  if (error?.type === 'encoding.unsupported' || error?.type === 'charset.unsupported') {
    return new ApiError('The request encoding is not supported.', {
      statusCode: 415,
      code: 'UNSUPPORTED_REQUEST_ENCODING'
    });
  }

  return new ApiError('The API could not process this request.', {
    statusCode: 500,
    code: 'INTERNAL_SERVER_ERROR'
  });
}

function apiErrorBody(error) {
  const body = {
    success: false,
    code: error.code,
    error: error.message
  };
  if (error.details !== undefined) body.details = error.details;
  return body;
}

function sendApiError(response, error) {
  const apiError = normalizeApiError(error);
  return response.status(apiError.statusCode).json(apiErrorBody(apiError));
}

function errorHandler(error, request, response, next) {
  if (response.headersSent) return next(error);

  const apiError = normalizeApiError(error);
  if (apiError.code === 'INTERNAL_SERVER_ERROR') {
    console.error('API request failed.', error?.name || 'unknown_error');
  }
  return response.status(apiError.statusCode).json(apiErrorBody(apiError));
}

module.exports = { apiErrorBody, errorHandler, normalizeApiError, sendApiError };
