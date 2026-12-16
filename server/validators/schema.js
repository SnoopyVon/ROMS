const valueValidators = require('./value-validators');

const FIELD_TYPES = new Set([
  'number',
  'positiveNumber',
  'integer',
  'currency',
  'percentage',
  'text',
  'enumeration',
  'id',
  'date',
  'time',
  'timestamp',
  'boolean',
  'array',
  'object'
]);
const REQUEST_PARTS = new Set(['body', 'params', 'query']);

function assertFieldSchema(fieldName, field) {
  if (!field || typeof field !== 'object' || Array.isArray(field)) {
    throw new TypeError(`Schema for "${fieldName}" must be an object.`);
  }
  if (!FIELD_TYPES.has(field.type)) {
    throw new TypeError(`Schema for "${fieldName}" has an unsupported field type.`);
  }
  if (field.required !== undefined && typeof field.required !== 'boolean') {
    throw new TypeError(`Schema for "${fieldName}" has an invalid required setting.`);
  }
  if (field.message !== undefined && typeof field.message !== 'string') {
    throw new TypeError(`Schema for "${fieldName}" has an invalid error message.`);
  }
  if (field.errorCode !== undefined && typeof field.errorCode !== 'string') {
    throw new TypeError(`Schema for "${fieldName}" has an invalid error code.`);
  }
  if (field.nullable !== undefined && typeof field.nullable !== 'boolean') {
    throw new TypeError(`Schema for "${fieldName}" has an invalid nullable setting.`);
  }
  if (field.type === 'enumeration'
    && !Array.isArray(field.values)
    && !(field.values instanceof Set)) {
    throw new TypeError(`Schema for "${fieldName}" must define enumeration values.`);
  }
  if (field.type === 'text') {
    const minLength = field.minLength === undefined ? 0 : field.minLength;
    const maxLength = field.maxLength === undefined ? Number.MAX_SAFE_INTEGER : field.maxLength;
    if (!Number.isSafeInteger(minLength) || !Number.isSafeInteger(maxLength)
      || minLength < 0 || maxLength < minLength) {
      throw new TypeError(`Schema for "${fieldName}" has invalid text length limits.`);
    }
  }
  if (field.type === 'array') {
    const minItems = field.minItems === undefined ? 0 : field.minItems;
    const maxItems = field.maxItems === undefined ? Number.MAX_SAFE_INTEGER : field.maxItems;
    if (!Number.isSafeInteger(minItems) || !Number.isSafeInteger(maxItems)
      || minItems < 0 || maxItems < minItems) {
      throw new TypeError(`Schema for "${fieldName}" has invalid array length limits.`);
    }
    if (!field.items || typeof field.items !== 'object' || Array.isArray(field.items)) {
      throw new TypeError(`Schema for "${fieldName}" must define item fields.`);
    }
    if (typeof field.items.type === 'string') {
      assertFieldSchema(`${fieldName}[]`, field.items);
    } else {
      for (const [itemFieldName, itemField] of Object.entries(field.items)) {
        assertFieldSchema(itemFieldName, itemField);
      }
    }
  }
  if (field.type === 'object') {
    if (!field.fields || typeof field.fields !== 'object' || Array.isArray(field.fields)) {
      throw new TypeError(`Schema for "${fieldName}" must define object fields.`);
    }
    for (const [childFieldName, childField] of Object.entries(field.fields)) {
      assertFieldSchema(childFieldName, childField);
    }
  }
  if (['number', 'positiveNumber', 'integer', 'currency', 'percentage'].includes(field.type)) {
    for (const boundary of ['min', 'max']) {
      if (field[boundary] !== undefined && !Number.isFinite(field[boundary])) {
        throw new TypeError(`Schema for "${fieldName}" has an invalid numeric boundary.`);
      }
    }
    if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
      throw new TypeError(`Schema for "${fieldName}" has reversed numeric boundaries.`);
    }
    if (field.type === 'integer'
      && [field.min, field.max].some(boundary => boundary !== undefined
        && !Number.isSafeInteger(boundary))) {
      throw new TypeError(`Schema for "${fieldName}" requires whole-number boundaries.`);
    }
  }
  if (field.rules !== undefined
    && (!Array.isArray(field.rules)
      || field.rules.some(rule => !rule || typeof rule.validate !== 'function'))) {
    throw new TypeError(`Schema for "${fieldName}" has invalid business rules.`);
  }
}

function assertRequestSchema(schemas) {
  if (!schemas || typeof schemas !== 'object' || Array.isArray(schemas)) {
    throw new TypeError('Request schemas must be an object.');
  }
  for (const [part, fields] of Object.entries(schemas)) {
    if (!REQUEST_PARTS.has(part)) {
      throw new TypeError(`Unsupported request part "${part}".`);
    }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      throw new TypeError(`Schema for request part "${part}" must be an object.`);
    }
    for (const [fieldName, field] of Object.entries(fields)) {
      assertFieldSchema(fieldName, field);
    }
  }
}

function validateTypedValue(value, field) {
  switch (field.type) {
    case 'number':
      return valueValidators.isNumberValue(value, { min: field.min, max: field.max });
    case 'positiveNumber':
      return valueValidators.isPositiveNumber(value, { max: field.max });
    case 'integer':
      return valueValidators.isIntegerValue(value, { min: field.min, max: field.max });
    case 'currency':
      return valueValidators.isCurrencyValue(value, { min: field.min, max: field.max });
    case 'percentage':
      return valueValidators.isPercentage(value, { min: field.min, max: field.max });
    case 'text':
      return valueValidators.isTextLength(value, {
        min: field.minLength,
        max: field.maxLength
      });
    case 'enumeration':
      return valueValidators.isEnumeration(value, field.values);
    case 'id':
      return valueValidators.isId(value);
    case 'date':
      return valueValidators.isDateValue(value);
    case 'time':
      return valueValidators.isTimeValue(value);
    case 'timestamp':
      return valueValidators.isTimestampValue(value);
    case 'boolean':
      return valueValidators.isBooleanValue(value);
    case 'array':
      return Array.isArray(value)
        && value.length >= (field.minItems === undefined ? 0 : field.minItems)
        && value.length <= (field.maxItems === undefined ? Number.MAX_SAFE_INTEGER : field.maxItems);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    default:
      return false;
  }
}

function validateObject(value, fields, part) {
  const errors = [];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return [{
      field: part,
      code: 'INVALID_TYPE',
      message: `Request ${part} must be an object.`
    }];
  }

  for (const key of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) {
      errors.push({
        field: `${part}.${key}`,
        code: 'UNKNOWN_FIELD',
        message: 'Unexpected field.'
      });
    }
  }

  for (const [fieldName, field] of Object.entries(fields)) {
    const fieldValue = value[fieldName];
    if (fieldValue === undefined || fieldValue === null) {
      if (field.required && !(field.nullable && fieldValue === null)) {
        errors.push({
          field: `${part}.${fieldName}`,
          code: 'REQUIRED_FIELD',
          message: `${fieldName} is required.`
        });
      }
      continue;
    }
    if (field.required && !valueValidators.isRequired(fieldValue)) {
      errors.push({
        field: `${part}.${fieldName}`,
        code: 'REQUIRED_FIELD',
        message: `${fieldName} is required.`
      });
      continue;
    }
    if (!validateTypedValue(fieldValue, field)) {
      errors.push({
        field: `${part}.${fieldName}`,
        code: field.errorCode || 'INVALID_VALUE',
        message: field.message || `${fieldName} has an invalid value.`
      });
      continue;
    }
    if (field.type === 'array') {
      if (typeof field.items.type === 'string') {
        fieldValue.forEach((item, index) => {
          if (!validateTypedValue(item, field.items)) {
            errors.push({
              field: `${part}.${fieldName}.${index}`,
              code: field.items.errorCode || 'INVALID_VALUE',
              message: field.items.message || `${fieldName} contains an invalid value.`
            });
          }
          for (const rule of field.items.rules || []) {
            if (!rule.validate(item)) {
              errors.push({
                field: `${part}.${fieldName}.${index}`,
                code: rule.code || 'BUSINESS_RULE_VIOLATION',
                message: rule.message
              });
            }
          }
        });
      } else {
        fieldValue.forEach((item, index) => {
          errors.push(...validateObject(item, field.items, `${part}.${fieldName}.${index}`));
        });
      }
    }
    if (field.type === 'object') {
      errors.push(...validateObject(fieldValue, field.fields, `${part}.${fieldName}`));
    }
    for (const rule of field.rules || []) {
      if (!rule.validate(fieldValue)) {
        errors.push({
          field: `${part}.${fieldName}`,
          code: rule.code || 'BUSINESS_RULE_VIOLATION',
          message: rule.message
        });
      }
    }
  }
  return errors;
}

function validateRequestParts(request, schemas) {
  return Object.entries(schemas).flatMap(([part, fields]) => (
    validateObject(request[part], fields, part)
  ));
}

module.exports = { assertRequestSchema, validateRequestParts };
