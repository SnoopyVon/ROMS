const businessRules = require('./business-rules');
const schema = require('./schema');
const valueValidators = require('./value-validators');
const { validateRequest } = require('../middleware/validate-request');

module.exports = {
  ...businessRules,
  ...schema,
  ...valueValidators,
  validateRequest
};
