const { ValidationError } = require('../errors/api-error');
const { assertRequestSchema, validateRequestParts } = require('../validators/schema');

function validateRequest(schemas) {
  assertRequestSchema(schemas);
  return function requestValidationMiddleware(request, response, next) {
    const issues = validateRequestParts(request, schemas);
    if (issues.length) return next(new ValidationError(issues));
    return next();
  };
}

module.exports = { validateRequest };
