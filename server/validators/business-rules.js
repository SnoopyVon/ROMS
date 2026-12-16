const { isIntegerValue, isNumberValue } = require('./value-validators');

function createRangeRule({
  name,
  min = Number.MIN_SAFE_INTEGER,
  max = Number.MAX_SAFE_INTEGER,
  integer = false,
  message
} = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new TypeError('A business rule name is required.');
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
    throw new TypeError('A business rule requires a valid minimum and maximum.');
  }
  if (typeof integer !== 'boolean'
    || (integer && (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)))) {
    throw new TypeError('Integer business rules require whole-number boundaries.');
  }

  return Object.freeze({
    name,
    code: 'BUSINESS_RULE_VIOLATION',
    message: message || `${name} must be between ${min} and ${max}.`,
    validate(value) {
      const isValidNumber = integer
        ? isIntegerValue(value, { min, max })
        : isNumberValue(value, { min, max });
      return isValidNumber;
    }
  });
}

function createPrecisionRule({ name, decimalPlaces, message } = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new TypeError('A business rule name is required.');
  }
  if (!Number.isSafeInteger(decimalPlaces) || decimalPlaces < 0 || decimalPlaces > 12) {
    throw new TypeError('A precision rule requires between 0 and 12 decimal places.');
  }

  const factor = 10 ** decimalPlaces;
  return Object.freeze({
    name,
    code: 'BUSINESS_RULE_VIOLATION',
    message: message || `${name} must have no more than ${decimalPlaces} decimal places.`,
    validate(value) {
      if (!Number.isFinite(value)) return false;
      const scaled = value * factor;
      return Math.abs(scaled - Math.round(scaled))
        <= Number.EPSILON * Math.max(1, Math.abs(scaled)) * 2;
    }
  });
}

module.exports = { createPrecisionRule, createRangeRule };
