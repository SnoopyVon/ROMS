const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { errorHandler } = require('../../server/errors/error-handler');
const {
  createRangeRule,
  createPrecisionRule,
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
  isTimestampValue,
  validateRequest
} = require('../../server/validators');

const requestSchemas = {
  body: {
    openingCash: {
      type: 'currency',
      required: true,
      rules: [createRangeRule({
        name: 'Opening cash',
        min: 0,
        max: 50000,
        message: 'Opening cash must be between 0 and 50,000.'
      })]
    },
    tableCount: {
      type: 'integer',
      required: true,
      rules: [createRangeRule({
        name: 'Table count',
        min: 1,
        max: 40,
        integer: true,
        message: 'Table count must be between 1 and 40.'
      })]
    },
    guestCount: {
      type: 'integer',
      required: true,
      rules: [createRangeRule({
        name: 'Guest count',
        min: 1,
        max: 1000,
        integer: true,
        message: 'Guest count must be between 1 and 1,000.'
      })]
    },
    referenceId: { type: 'id', required: true },
    serviceDate: { type: 'date', required: true },
    serviceTime: { type: 'time', required: true },
    status: { type: 'enumeration', values: ['Open', 'Closed'], required: true },
    note: { type: 'text', maxLength: 80 },
    trackExpiry: { type: 'boolean', required: true },
    createdAt: { type: 'timestamp', required: true },
    lines: {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      required: true,
      items: {
        id: { type: 'id', required: true },
        quantity: { type: 'positiveNumber', required: true }
      }
    }
  }
};

function createValidationApp() {
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  app.post('/validate', validateRequest(requestSchemas), (request, response) => {
    response.status(200).json({ success: true });
  });
  app.get('/failure', () => {
    throw new Error('private upstream details');
  });
  app.use(errorHandler);
  return app;
}

async function withServer(app, callback) {
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
}

const validRequest = {
  openingCash: 0,
  tableCount: 40,
  guestCount: 1000,
  referenceId: 'RSV-ABC123',
  serviceDate: '2028-02-29',
  serviceTime: '23:59',
  status: 'Open',
  note: '',
  trackExpiry: false,
  createdAt: '2028-02-29T23:59:00.000Z',
  lines: [{ id: 'LINE-1', quantity: 0.125 }]
};

async function postJson(baseUrl, body) {
  return fetch(`${baseUrl}/validate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

test('numeric validators accept finite values within supported ranges', () => {
  assert.equal(isPositiveNumber(0.01), true);
  assert.equal(isIntegerValue(0), true);
  assert.equal(isNumberValue(-12.5), true);
  assert.equal(isCurrencyValue(0), true);
  assert.equal(isCurrencyValue(1234.56), true);
  assert.equal(isPercentage(100), true);
});

test('numeric validators reject negatives, invalid types, fractions, and overflow', () => {
  assert.equal(isPositiveNumber(0), false);
  assert.equal(isPositiveNumber(-1), false);
  assert.equal(isPositiveNumber('2'), false);
  assert.equal(isPositiveNumber(Number.POSITIVE_INFINITY), false);
  assert.equal(isIntegerValue(1.5), false);
  assert.equal(isIntegerValue(Number.MAX_SAFE_INTEGER + 1), false);
  assert.equal(isNumberValue(Number.NaN), false);
  assert.equal(isCurrencyValue(-0.01), false);
  assert.equal(isCurrencyValue(1.234), false);
  assert.equal(isCurrencyValue(Number.MIN_VALUE), false);
  assert.equal(isCurrencyValue(Number.MAX_VALUE), false);
  assert.equal(isPercentage(-0.01), false);
  assert.equal(isPercentage(100.01), false);
});

test('text, required, enumeration, identifier, date, and time validators reject malformed values', () => {
  assert.equal(isTextLength('ROMS', { min: 1, max: 4 }), true);
  assert.equal(isTextLength('too long', { max: 3 }), false);
  assert.equal(isTextLength(12), false);
  assert.equal(isRequired('   '), false);
  assert.equal(isRequired(0), true);
  assert.equal(isRequired(false), true);
  assert.equal(isEnumeration('Open', ['Open', 'Closed']), true);
  assert.equal(isEnumeration('open', ['Open', 'Closed']), false);
  assert.equal(isId('RSV-ABC123'), true);
  assert.equal(isId(' bad/id '), false);
  assert.equal(isDateValue('2028-02-29'), true);
  assert.equal(isDateValue('2027-02-29'), false);
  assert.equal(isDateValue('2027-13-01'), false);
  assert.equal(isTimeValue('23:59'), true);
  assert.equal(isTimeValue('24:00'), false);
  assert.equal(isTimeValue('9:30'), false);
  assert.equal(isBooleanValue(false), true);
  assert.equal(isBooleanValue('false'), false);
  assert.equal(isTimestampValue('2028-02-29T23:59:00.000Z'), true);
  assert.equal(isTimestampValue('2027-02-29T23:59:00.000Z'), false);
  assert.equal(isTimestampValue('2028-02-29'), false);
});

test('configured business ranges accept their boundaries and reject out-of-range values', () => {
  const openingCash = createRangeRule({ name: 'Opening cash', min: 0, max: 25000 });
  const tableCount = createRangeRule({ name: 'Table count', min: 1, max: 40, integer: true });
  assert.equal(openingCash.validate(0), true);
  assert.equal(openingCash.validate(25000), true);
  assert.equal(openingCash.validate(25000.01), false);
  assert.equal(tableCount.validate(1), true);
  assert.equal(tableCount.validate(40), true);
  assert.equal(tableCount.validate(0), false);
  assert.equal(tableCount.validate(1.5), false);
  assert.throws(() => createRangeRule({ name: 'Broken', min: 5, max: 1 }), TypeError);
  assert.throws(() => createRangeRule({
    name: 'Broken integer range',
    min: 1.5,
    max: 5,
    integer: true
  }), TypeError);
  const fourPlaces = createPrecisionRule({ name: 'Quantity', decimalPlaces: 4 });
  assert.equal(fourPlaces.validate(12.3456), true);
  assert.equal(fourPlaces.validate(12.34567), false);
  assert.throws(() => createPrecisionRule({ name: 'Quantity', decimalPlaces: 13 }), TypeError);
});

test('request middleware accepts valid boundary values and returns a standard success response', async () => {
  await withServer(createValidationApp(), async baseUrl => {
    const response = await postJson(baseUrl, validRequest);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true });
  });
});

test('request middleware validates nested objects and primitive arrays', async () => {
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  app.post('/structured', validateRequest({
    body: {
      profile: {
        type: 'object',
        required: true,
        fields: {
          name: { type: 'text', required: true, minLength: 1, maxLength: 20 },
          active: { type: 'boolean', required: true }
        }
      },
      descriptor: {
        type: 'array',
        required: true,
        minItems: 2,
        maxItems: 2,
        items: { type: 'number', min: -1, max: 1 }
      }
    }
  }), (request, response) => response.status(200).json({ success: true }));
  app.use(errorHandler);

  await withServer(app, async baseUrl => {
    const validResponse = await fetch(`${baseUrl}/structured`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        profile: { name: 'Staff User', active: true },
        descriptor: [0.25, -0.5]
      })
    });
    assert.equal(validResponse.status, 200);

    const invalidResponse = await fetch(`${baseUrl}/structured`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        profile: { name: 'Staff User', active: 'true', unexpected: true },
        descriptor: [0.25, 2]
      })
    });
    assert.equal(invalidResponse.status, 422);
    const invalidBody = await invalidResponse.json();
    assert.ok(invalidBody.details.issues.some(issue => issue.field === 'body.profile.active'));
    assert.ok(invalidBody.details.issues.some(issue => issue.field === 'body.profile.unexpected'));
    assert.ok(invalidBody.details.issues.some(issue => issue.field === 'body.descriptor.1'));
  });
});

test('request middleware reports missing fields, empty strings, and type mismatches', async () => {
  await withServer(createValidationApp(), async baseUrl => {
    const missing = { ...validRequest };
    delete missing.openingCash;
    const missingResponse = await postJson(baseUrl, missing);
    assert.equal(missingResponse.status, 422);
    const missingBody = await missingResponse.json();
    assert.equal(missingBody.success, false);
    assert.equal(missingBody.code, 'VALIDATION_ERROR');
    assert.ok(missingBody.details.issues.some(issue => issue.code === 'REQUIRED_FIELD'));

    const emptyResponse = await postJson(baseUrl, { ...validRequest, referenceId: '  ' });
    assert.equal(emptyResponse.status, 422);
    assert.ok((await emptyResponse.json()).details.issues
      .some(issue => issue.field === 'body.referenceId' && issue.code === 'REQUIRED_FIELD'));

    const wrongTypeResponse = await postJson(baseUrl, {
      ...validRequest,
      openingCash: '100.00',
      tableCount: 1.5
    });
    assert.equal(wrongTypeResponse.status, 422);
    assert.equal((await wrongTypeResponse.json()).details.issues.length, 2);
  });
});

test('request middleware rejects negative, over-limit, malformed, and unknown values', async () => {
  await withServer(createValidationApp(), async baseUrl => {
    const invalidValues = [
      { ...validRequest, openingCash: -1 },
      { ...validRequest, openingCash: 50000.01 },
      { ...validRequest, openingCash: Number.MAX_VALUE },
      { ...validRequest, tableCount: 0 },
      { ...validRequest, guestCount: 1001 },
      { ...validRequest, serviceDate: '2027-02-29' },
      { ...validRequest, serviceTime: '25:00' },
      { ...validRequest, status: 'Pending' },
      { ...validRequest, referenceId: 'bad/id' },
      { ...validRequest, trackExpiry: 'false' },
      { ...validRequest, createdAt: '2028-02-30T12:00:00Z' },
      { ...validRequest, extraField: 'not allowed' }
    ];

    for (const invalidValue of invalidValues) {
      const response = await postJson(baseUrl, invalidValue);
      assert.equal(response.status, 422);
      assert.equal((await response.json()).success, false);
    }
  });

  test('nested array schemas validate item fields and reject malformed rows', async () => {
    await withServer(createValidationApp(), async baseUrl => {
      const response = await postJson(baseUrl, {
        ...validRequest,
        lines: [
          { id: 'LINE-1', quantity: 1 },
          { id: 'LINE-2', quantity: '2' }
        ]
      });
      assert.equal(response.status, 422);
      const body = await response.json();
      assert.ok(body.details.issues.some(issue => issue.field === 'body.lines.1.quantity'));
    });
  });
});

test('request middleware rejects non-object request bodies', async () => {
  await withServer(createValidationApp(), async baseUrl => {
    const response = await postJson(baseUrl, []);
    assert.equal(response.status, 422);
    const body = await response.json();
    assert.equal(body.code, 'VALIDATION_ERROR');
    assert.equal(body.details.issues[0].code, 'INVALID_TYPE');
  });
});

test('unexpected errors use a generic standardized response', async () => {
  await withServer(createValidationApp(), async baseUrl => {
    const response = await fetch(`${baseUrl}/failure`);
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.deepEqual(body, {
      success: false,
      code: 'INTERNAL_SERVER_ERROR',
      error: 'The API could not process this request.'
    });
    assert.equal(JSON.stringify(body).includes('private upstream details'), false);
  });
});
