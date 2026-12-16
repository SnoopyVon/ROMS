const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { createApp } = require('../../server/app');

function createPosApp({
  role = 'Receptionist',
  rpcResults = {}
} = {}) {
  const calls = [];
  const app = createApp({
    reservationClientFactory: () => ({ async rpc() { return { data: 'unused', error: null }; } }),
    inventoryStaffAuthenticator: async token => token === 'staff-token'
      ? { userId: 'staff-1', role, client: {} }
      : null,
    serviceRoleClient: {
      async rpc(name, args) {
        calls.push({ name, args });
        const result = rpcResults[name];
        return typeof result === 'function' ? result(args) : result || { data: null, error: null };
      }
    }
  });
  return { app, calls };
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

async function request(baseUrl, path, {
  method = 'POST',
  body = {},
  token = 'staff-token'
} = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json'
    },
    body: JSON.stringify(body)
  });
}

const validBill = {
  billId: null,
  customerName: 'Walk-in guest',
  notes: '',
  reservationId: null,
  adultCount: 2,
  seniorCount: 0,
  kidsCount: 0,
  compedCount: 0,
  discountId: null,
  discountReason: '',
  extraLines: [{ line_id: null, charge_item_id: 'CHARGE-1', quantity: 1.5 }],
  idempotencyKey: 'POSCREATE-1',
  tableId: null,
  chargeExtraPax: false
};

test('POS routes require active staff authentication and authorized roles', async () => {
  const unauthenticated = createPosApp();
  await withServer(unauthenticated.app, async baseUrl => {
    const response = await request(baseUrl, '/api/pos/shifts', {
      body: { openingCash: 100, notes: '' },
      token: null
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'AUTHENTICATION_REQUIRED');
  });
  assert.equal(unauthenticated.calls.length, 0);

  const unauthorized = createPosApp({ role: 'Chef / Kitchen Staff' });
  await withServer(unauthorized.app, async baseUrl => {
    const response = await request(baseUrl, '/api/pos/shifts', {
      body: { openingCash: 100, notes: '' }
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'FORBIDDEN');
  });
  assert.equal(unauthorized.calls.length, 0);
});

test('shift cash validation rejects negative, fractional-cent, overflow, and malformed values before writes', async () => {
  const { app, calls } = createPosApp();
  await withServer(app, async baseUrl => {
    for (const openingCash of [-1, 0.001, 10000000000, '100']) {
      const response = await request(baseUrl, '/api/pos/shifts', {
        body: { openingCash, notes: '' }
      });
      assert.equal(response.status, 422);
      assert.equal((await response.json()).code, 'VALIDATION_ERROR');
    }

    const malformed = await fetch(`${baseUrl}/api/pos/shifts`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer staff-token',
        'content-type': 'application/json'
      },
      body: '{"openingCash":'
    });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).code, 'MALFORMED_JSON');
  });
  assert.equal(calls.length, 0);
});

test('valid shift opening and close use service-only gateway wrappers', async () => {
  const openedShift = { id: 'SHIFT-1', status: 'Open' };
  const closedShift = { id: 'SHIFT-1', status: 'Closed' };
  const { app, calls } = createPosApp({
    rpcResults: {
      costtrack_api_pos_open_shift: { data: { shift: openedShift }, error: null },
      costtrack_api_pos_close_shift: {
        data: { shift: closedShift, blocked: false, cash_variance: 0 },
        error: null
      }
    }
  });
  await withServer(app, async baseUrl => {
    const open = await request(baseUrl, '/api/pos/shifts', {
      body: { openingCash: 100, notes: 'Opening float' }
    });
    assert.equal(open.status, 201);
    assert.deepEqual((await open.json()).shift, openedShift);

    const close = await request(baseUrl, '/api/pos/shifts/SHIFT-1/close', {
      body: { countedCash: 100.25, notes: 'Counted' }
    });
    assert.equal(close.status, 200);
    assert.deepEqual((await close.json()).shift, closedShift);
  });
  assert.deepEqual(calls, [
    {
      name: 'costtrack_api_pos_open_shift',
      args: { actor_user_id: 'staff-1', opening_cash: 100, notes_value: 'Opening float' }
    },
    {
      name: 'costtrack_api_pos_close_shift',
      args: {
        actor_user_id: 'staff-1',
        shift_id_value: 'SHIFT-1',
        counted_cash: 100.25,
        notes_value: 'Counted'
      }
    }
  ]);
});

test('cash drawer adjustments validate type, amount, reason, and idempotency before writing', async () => {
  const { app, calls } = createPosApp();
  await withServer(app, async baseUrl => {
    for (const body of [
      { movementType: 'refund', amount: 10, reason: 'Reason', idempotencyKey: 'key-1' },
      { movementType: 'paid_in', amount: 0, reason: 'Reason', idempotencyKey: 'key-1' },
      { movementType: 'paid_out', amount: 10.001, reason: 'Reason', idempotencyKey: 'key-1' },
      { movementType: 'paid_out', amount: 10, reason: '', idempotencyKey: 'key-1' },
      { movementType: 'paid_out', amount: 10, reason: 'Reason', idempotencyKey: '' }
    ]) {
      const response = await request(baseUrl, '/api/pos/shifts/SHIFT-1/cash-movements', { body });
      assert.equal(response.status, 422);
    }
  });
  assert.equal(calls.length, 0);
});

test('valid cash drawer adjustment calls the idempotent database operation', async () => {
  const movement = { id: 'MOV-1', amount: 25, movement_type: 'paid_out' };
  const { app, calls } = createPosApp({
    rpcResults: {
      costtrack_api_pos_record_cash_movement: {
        data: { movement, already_recorded: false },
        error: null
      }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/pos/shifts/SHIFT-1/cash-movements', {
      body: {
        movementType: 'paid_out',
        amount: 25,
        reason: 'Petty cash',
        idempotencyKey: 'POSMOV-1'
      }
    });
    assert.equal(response.status, 201);
    assert.deepEqual((await response.json()).movement, movement);
  });
  assert.deepEqual(calls, [{
    name: 'costtrack_api_pos_record_cash_movement',
    args: {
      actor_user_id: 'staff-1',
      shift_id_value: 'SHIFT-1',
      movement_type_value: 'paid_out',
      amount_value: 25,
      reason_value: 'Petty cash',
      idempotency_key_value: 'POSMOV-1'
    }
  }]);
});

test('POS bill writes validate totals, extra-line types, quantities, and create idempotency', async () => {
  const { app, calls } = createPosApp();
  await withServer(app, async baseUrl => {
    const invalidBodies = [
      { ...validBill, adultCount: 1001 },
      { ...validBill, adultCount: 1, seniorCount: 1000 },
      { ...validBill, adultCount: -1 },
      { ...validBill, adultCount: 0, extraLines: [] },
      { ...validBill, idempotencyKey: null },
      { ...validBill, discountId: 'DISCOUNT-1', discountReason: '' },
      { ...validBill, extraLines: [{ line_id: null, charge_item_id: null, quantity: 1 }] },
      { ...validBill, extraLines: [{ line_id: null, charge_item_id: 'CHARGE-1', quantity: 10000.01 }] },
      { ...validBill, extraLines: [{ line_id: null, charge_item_id: 'CHARGE-1', quantity: '2' }] },
      { ...validBill, total: -1 }
    ];
    for (const body of invalidBodies) {
      const response = await request(baseUrl, '/api/pos/bills', { body });
      assert.equal(response.status, 422);
    }
  });
  assert.equal(calls.length, 0);
});

test('bill payment rejects negative, over-limit, malformed, and non-currency tender amounts', async () => {
  const { app, calls } = createPosApp();
  await withServer(app, async baseUrl => {
    for (const tenderedAmount of [-1, 10000000000, 25.001, '25']) {
      const response = await request(baseUrl, '/api/pos/bills/BILL-1/close', {
        body: { tenderedAmount, idempotencyKey: 'POSPAY-1' }
      });
      assert.equal(response.status, 422);
    }
  });
  assert.equal(calls.length, 0);
});

test('valid POS bill save and payment use authenticated gateway operations', async () => {
  const bill = { id: 'BILL-1', status: 'Open' };
  const payment = { id: 'PAY-1', amount: 25 };
  const { app, calls } = createPosApp({
    rpcResults: {
      costtrack_api_pos_save_bill: {
        data: { bill, lines: [], totals: {}, already_created: false },
        error: null
      },
      costtrack_api_pos_close_bill: {
        data: { bill: { ...bill, status: 'Closed' }, payment },
        error: null
      }
    }
  });
  await withServer(app, async baseUrl => {
    const save = await request(baseUrl, '/api/pos/bills', { body: validBill });
    assert.equal(save.status, 201);
    assert.deepEqual((await save.json()).bill, bill);

    const close = await request(baseUrl, '/api/pos/bills/BILL-1/close', {
      body: { tenderedAmount: 25, idempotencyKey: 'POSPAY-1' }
    });
    assert.equal(close.status, 200);
    assert.deepEqual((await close.json()).payment, payment);
  });
  assert.equal(calls[0].name, 'costtrack_api_pos_save_bill');
  assert.deepEqual(calls[0].args, {
    actor_user_id: 'staff-1',
    payload: {
      bill_id: null,
      customer_name: 'Walk-in guest',
      notes: '',
      reservation_id: null,
      adult_count: 2,
      senior_count: 0,
      kids_count: 0,
      comped_count: 0,
      discount_id: null,
      discount_reason: '',
      extra_lines: validBill.extraLines,
      idempotency_key: 'POSCREATE-1',
      table_id: null,
      charge_extra_pax: false
    }
  });
  assert.deepEqual(calls[1].args, {
    actor_user_id: 'staff-1',
    bill_id_value: 'BILL-1',
    tendered_amount: 25,
    idempotency_key_value: 'POSPAY-1'
  });
});

test('walk-in bill validates guest/contact inputs and then calls the atomic POS gateway', async () => {
  const walkInResult = {
    reservation: { id: 'WI-1' },
    bill: { id: 'BILL-1' },
    lines: []
  };
  const { app, calls } = createPosApp({
    rpcResults: {
      costtrack_api_pos_seat_and_open_walkin: { data: walkInResult, error: null }
    }
  });
  const walkIn = {
    customerName: 'Guest',
    phone: '09171234567',
    email: 'guest@example.com',
    date: '2027-01-15',
    time: '18:00',
    tableId: 'TABLE-1',
    adultCount: 2,
    seniorCount: 0,
    kidsCount: 0,
    notes: '',
    idempotencyKey: 'WALKIN-1'
  };
  await withServer(app, async baseUrl => {
    for (const body of [
      { ...walkIn, date: '2027-02-30' },
      { ...walkIn, time: '25:30' },
      { ...walkIn, email: 'not-an-email' },
      { ...walkIn, adultCount: 0 },
      { ...walkIn, phone: '12' }
    ]) {
      const invalid = await request(baseUrl, '/api/pos/walk-ins', { body });
      assert.equal(invalid.status, 422);
    }
    const response = await request(baseUrl, '/api/pos/walk-ins', { body: walkIn });
    assert.equal(response.status, 201);
    assert.deepEqual((await response.json()).bill, walkInResult.bill);
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'costtrack_api_pos_seat_and_open_walkin');
  assert.equal(calls[0].args.actor_user_id, 'staff-1');
  assert.equal(calls[0].args.payload.idempotency_key, 'WALKIN-1');
});

test('POS approval writes enforce Manager and Administrator roles', async () => {
  const unauthorized = createPosApp({ role: 'Receptionist' });
  await withServer(unauthorized.app, async baseUrl => {
    const response = await request(baseUrl, '/api/pos/approvals/APPROVAL-1/decision', {
      body: { decision: 'approve', reason: '' }
    });
    assert.equal(response.status, 403);
  });
  assert.equal(unauthorized.calls.length, 0);

  const missingReason = createPosApp({ role: 'Manager' });
  await withServer(missingReason.app, async baseUrl => {
    const response = await request(baseUrl, '/api/pos/approvals/APPROVAL-1/decision', {
      body: { decision: 'reject', reason: '' }
    });
    assert.equal(response.status, 422);
  });
  assert.equal(missingReason.calls.length, 0);
});

test('Manager approval decision uses the guarded service-only wrapper', async () => {
  const approval = { id: 'APPROVAL-1', status: 'Approved' };
  const bill = { id: 'BILL-1', status: 'Voided' };
  const { app, calls } = createPosApp({
    role: 'Manager',
    rpcResults: {
      costtrack_api_pos_decide_bill_approval: {
        data: { approval, bill },
        error: null
      }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/pos/approvals/APPROVAL-1/decision', {
      body: { decision: 'approve', reason: '' }
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).approval, approval);
  });
  assert.deepEqual(calls, [{
    name: 'costtrack_api_pos_decide_bill_approval',
    args: {
      actor_user_id: 'staff-1',
      approval_id_value: 'APPROVAL-1',
      decision_value: 'approve',
      decision_reason_value: ''
    }
  }]);
});

test('database state conflicts return a consistent conflict response', async () => {
  const { app } = createPosApp({
    rpcResults: {
      costtrack_api_pos_open_shift: {
        data: null,
        error: { code: '23505', message: 'duplicate open shift' }
      }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/pos/shifts', {
      body: { openingCash: 0, notes: '' }
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'CONFLICT');
  });
});

test('duplicate shift closing is surfaced as a state conflict', async () => {
  const { app } = createPosApp({
    rpcResults: {
      costtrack_api_pos_close_shift: {
        data: null,
        error: { code: '55000', message: 'This cashier shift is already closed.' }
      }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/pos/shifts/SHIFT-1/close', {
      body: { countedCash: 100, notes: '' }
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'INVALID_STATE',
      error: 'This cashier shift is already closed.'
    });
  });
});
