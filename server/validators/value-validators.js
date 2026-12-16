const MAX_SAFE_NUMBER = Number.MAX_SAFE_INTEGER;

function isNumberValue(value, { min = -MAX_SAFE_NUMBER, max = MAX_SAFE_NUMBER } = {}) {
  return Number.isFinite(min)
    && Number.isFinite(max)
    && min <= max
    && typeof value === 'number'
    && Number.isFinite(value)
    && Math.abs(value) <= MAX_SAFE_NUMBER
    && value >= min
    && value <= max;
}

function isPositiveNumber(value, { max = MAX_SAFE_NUMBER } = {}) {
  return isNumberValue(value, { min: Number.MIN_VALUE, max });
}

function isIntegerValue(value, {
  min = Number.MIN_SAFE_INTEGER,
  max = MAX_SAFE_NUMBER
} = {}) {
  return Number.isSafeInteger(min)
    && Number.isSafeInteger(max)
    && min <= max
    && Number.isSafeInteger(value)
    && value >= min
    && value <= max;
}

function isCurrencyValue(value, { min = 0, max = MAX_SAFE_NUMBER / 100 } = {}) {
  if (!isNumberValue(value, { min, max })) return false;
  const cents = value * 100;
  const roundedCents = Math.round(cents);
  return Number.isSafeInteger(roundedCents)
    && roundedCents / 100 === value;
}

function isPercentage(value, { min = 0, max = 100 } = {}) {
  return isNumberValue(value, { min, max });
}

function isTextLength(value, { min = 0, max = MAX_SAFE_NUMBER } = {}) {
  return typeof value === 'string'
    && Number.isSafeInteger(min)
    && Number.isSafeInteger(max)
    && min >= 0
    && max >= min
    && value.length >= min
    && value.length <= max;
}

function isRequired(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function isEnumeration(value, allowedValues) {
  if (Array.isArray(allowedValues)) return allowedValues.includes(value);
  return allowedValues instanceof Set && allowedValues.has(value);
}

function isId(value) {
  return typeof value === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function isDateValue(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12) return false;

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31, leapYear ? 29 : 28, 31, 30, 31, 30,
    31, 31, 30, 31, 30, 31
  ];
  return day >= 1 && day <= daysInMonth[month - 1];
}

function isTimeValue(value) {
  return typeof value === 'string'
    && /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value);
}

function isBooleanValue(value) {
  return typeof value === 'boolean';
}

function isTimestampValue(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.\d+)?(?:Z|[+-](?:0\d|1\d|2[0-3]):[0-5]\d)$/.exec(value);
  return Boolean(match && isDateValue(match[1]) && Number.isFinite(Date.parse(value)));
}

module.exports = {
  isBooleanValue,
  isCurrencyValue,
  isDateValue,
  isEnumeration,
  isId,
  isIntegerValue,
  isNumberValue,
  isPercentage,
  isPositiveNumber,
  isRequired,
  isTextLength,
  isTimeValue,
  isTimestampValue
};
