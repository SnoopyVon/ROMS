const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { createApp } = require('../../server/app');

const validReservation = {
  id: 'RS-NEW1',
  name: 'Example Guest',
  email: 'guest@example.com',
  phone: '',
  reservation_date: '2027-01-15',
  reservation_time: '18:00',
  guests: 3,
  adults: 2,
  senior_pwd_count: 0,
  children: 1,
  source: 'Website',
  occasion: '',
  status: 'Pending',
  preference: '',
  request: '',
  table_id: null,
  type: 'Reservation',
  actual_covers: null,
  last_correction_reason: '',
  package_charge_item_id: null,
  package_tier_id: null,
  package_pax_count: null,
  package_override_reason: ''
};

function createQueryClient({
  role = 'Receptionist',
  rpcResults = {},
  table = { id: 'T-1', seats: 4, status: 'Available' },
  reservations = [],
  existingReservation
} = {}) {
  const rpcCalls = [];
  const queries = [];
  const serviceClient = {
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      const result = rpcResults[name];
      return typeof result === 'function' ? result(args) : result || { data: null, error: null };
    },
    from(tableName) {
      const query = { table: tableName, filters: [] };
      queries.push(query);
      const result = tableName === 'restaurant_tables'
        ? { data: table, error: null }
        : {
          data: query.filters.some(filter => filter.column === 'id')
            ? existingReservation
            : reservations,
          error: null
        };
      const builder = {
        select(columns) {
          query.columns = columns;
          return this;
        },
        eq(column, value) {
          query.filters.push({ column, value });
          return this;
        },
        in(column, values) {
          query.filters.push({ column, values });
          return this;
        },
        gte(column, value) {
          query.filters.push({ column, value });
          return this;
        },
        maybeSingle() {
          const current = tableName === 'restaurant_tables'
            ? { data: table, error: null }
            : { data: existingReservation || null, error: null };
          return Promise.resolve(current);
        },
        then(resolve, reject) {
          const current = tableName === 'restaurant_tables'
            ? { data: table ? [table] : [], error: null }
            : { data: reservations, error: null };
          return Promise.resolve(current).then(resolve, reject);
        }
      };
      query.result = result;
      return builder;
    }
  };
  const app = createApp({
    reservationClientFactory: () => ({ async rpc() { return { data: 'unused', error: null }; } }),
    inventoryStaffAuthenticator: async token => token === 'staff-token'
      ? { userId: 'staff-1', role, client: {} }
      : null,
    serviceRoleClient: serviceClient
  });
  return { app, rpcCalls, queries };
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

test('reservation and table writes require staff authentication and role authorization', async () => {
  const unauthenticated = createQueryClient();
  await withServer(unauthenticated.app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations', {
      body: validReservation,
      token: null
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'AUTHENTICATION_REQUIRED');
  });
  assert.equal(unauthenticated.rpcCalls.length, 0);

  const unauthorized = createQueryClient({ role: 'Chef / Kitchen Staff' });
  await withServer(unauthorized.app, async baseUrl => {
    const reservationResponse = await request(baseUrl, '/api/staff/reservations', {
      body: validReservation
    });
    assert.equal(reservationResponse.status, 403);
    assert.equal((await reservationResponse.json()).code, 'FORBIDDEN');

    const tableResponse = await request(baseUrl, '/api/tables', {
      body: { id: 'T-1', seats: 4, table_type: 'Family', area: 'Front', x: 0, y: 0 }
    });
    assert.equal(tableResponse.status, 403);
  });
  assert.equal(unauthorized.rpcCalls.length, 0);
});

test('reservation validation rejects past or malformed dates, bad times, and invalid guest totals before writes', async () => {
  const { app, rpcCalls } = createQueryClient();
  await withServer(app, async baseUrl => {
    const invalidReservations = [
      { ...validReservation, reservation_date: '2026-01-01' },
      { ...validReservation, reservation_date: '2027-02-30' },
      { ...validReservation, reservation_time: '25:00' },
      { ...validReservation, guests: 0, adults: 0 },
      { ...validReservation, guests: 4 },
      { ...validReservation, adults: 1001, guests: 1002 },
      { ...validReservation, email: '', phone: '' }
    ];
    for (const body of invalidReservations) {
      const response = await request(baseUrl, '/api/staff/reservations', { body });
      assert.equal(response.status, 422);
      assert.equal((await response.json()).code, 'VALIDATION_ERROR');
    }
  });
  assert.equal(rpcCalls.length, 0);
});

test('valid reservation creation uses the service-only database gateway', async () => {
  const saved = { ...validReservation, created_by: 'staff-1', updated_at: '2026-12-01T10:00:00Z' };
  const { app, rpcCalls } = createQueryClient({
    rpcResults: {
      costtrack_api_save_reservation: { data: saved, error: null }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations', { body: validReservation });
    const payload = await response.json();
    assert.equal(response.status, 201, JSON.stringify(payload));
    assert.deepEqual(payload.reservation, saved);
  });
  assert.deepEqual(rpcCalls, [{
    name: 'costtrack_api_save_reservation',
    args: {
      actor_user_id: 'staff-1',
      payload: validReservation,
      expected_updated_at: null
    }
  }]);
});

test('reservation updates validate current state and reject table assignments over capacity', async () => {
  const existing = {
    ...validReservation,
    id: 'RS-OLD1',
    table_id: null,
    updated_at: '2026-12-01T10:00:00Z'
  };
  const { app, rpcCalls } = createQueryClient({
    table: { id: 'T-1', seats: 2, status: 'Available' },
    existingReservation: existing
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations/RS-OLD1', {
      method: 'PATCH',
      body: {
        ...validReservation,
        id: undefined,
        table_id: 'T-1',
        expected_updated_at: existing.updated_at
      }
    });
    assert.equal(response.status, 422);
    assert.equal((await response.json()).code, 'VALIDATION_ERROR');
  });
  assert.equal(rpcCalls.length, 0);
});

test('reservation approval and cancellation use the update gateway and invalid transitions are rejected', async () => {
  const pending = {
    ...validReservation,
    updated_at: '2026-12-01T10:00:00Z'
  };
  const confirmed = { ...pending, status: 'Confirmed' };
  const approval = createQueryClient({
    existingReservation: pending,
    rpcResults: {
      costtrack_api_save_reservation: {
        data: { ...confirmed, updated_at: '2026-12-02T10:00:00Z' },
        error: null
      }
    }
  });
  const approvalBody = { ...confirmed, expected_updated_at: pending.updated_at };
  delete approvalBody.id;
  delete approvalBody.updated_at;
  await withServer(approval.app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations/RS-NEW1', {
      method: 'PATCH',
      body: approvalBody
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).reservation.status, 'Confirmed');
  });
  assert.equal(approval.rpcCalls[0].name, 'costtrack_api_save_reservation');

  const cancellation = createQueryClient({
    existingReservation: confirmed,
    rpcResults: {
      costtrack_api_save_reservation: {
        data: { ...confirmed, status: 'Cancelled', updated_at: '2026-12-03T10:00:00Z' },
        error: null
      }
    }
  });
  const cancellationBody = {
    ...validReservation,
    status: 'Cancelled',
    expected_updated_at: confirmed.updated_at
  };
  delete cancellationBody.id;
  await withServer(cancellation.app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations/RS-NEW1', {
      method: 'PATCH',
      body: cancellationBody
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).reservation.status, 'Cancelled');
  });

  const invalid = createQueryClient({ existingReservation: pending });
  const invalidBody = {
    ...validReservation,
    status: 'Completed',
    expected_updated_at: pending.updated_at
  };
  delete invalidBody.id;
  await withServer(invalid.app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations/RS-NEW1', {
      method: 'PATCH',
      body: invalidBody
    });
    assert.equal(response.status, 422);
    assert.equal((await response.json()).code, 'VALIDATION_ERROR');
  });
  assert.equal(invalid.rpcCalls.length, 0);
});

test('historical reservation corrections require an explicit reason', async () => {
  const existing = {
    ...validReservation,
    reservation_date: '2026-01-01',
    updated_at: '2026-01-01T10:00:00Z'
  };
  const { app, rpcCalls } = createQueryClient({
    role: 'Manager',
    existingReservation: existing
  });
  const body = {
    ...validReservation,
    name: 'Corrected Guest',
    reservation_date: existing.reservation_date,
    expected_updated_at: existing.updated_at
  };
  delete body.id;
  delete body.last_correction_reason;

  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations/RS-NEW1', {
      method: 'PATCH',
      body
    });
    assert.equal(response.status, 422);
    assert.equal((await response.json()).code, 'VALIDATION_ERROR');
  });
  assert.equal(rpcCalls.length, 0);
});

test('valid table assignment passes server availability checks and writes through the gateway', async () => {
  const existing = {
    ...validReservation,
    id: 'RS-OLD1',
    table_id: null,
    updated_at: '2026-12-01T10:00:00Z'
  };
  const body = { ...validReservation, table_id: 'T-1', expected_updated_at: existing.updated_at };
  delete body.id;
  const saved = { ...validReservation, id: existing.id, table_id: 'T-1', updated_at: '2026-12-16T10:00:00Z' };
  const { app, rpcCalls } = createQueryClient({
    table: { id: 'T-1', seats: 4, status: 'Available' },
    existingReservation: existing,
    rpcResults: { costtrack_api_save_reservation: { data: saved, error: null } }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations/RS-OLD1', {
      method: 'PATCH',
      body
    });
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(payload.reservation.table_id, 'T-1');
  });
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].name, 'costtrack_api_save_reservation');
  assert.equal(rpcCalls[0].args.payload.table_id, 'T-1');
  assert.equal(rpcCalls[0].args.expected_updated_at, existing.updated_at);
});

test('table assignment rejects overlapping active reservations before database writes', async () => {
  const existing = {
    ...validReservation,
    id: 'RS-OLD1',
    table_id: null,
    updated_at: '2026-12-01T10:00:00Z'
  };
  const { app, rpcCalls } = createQueryClient({
    existingReservation: existing,
    reservations: [{
      id: 'RS-OTHER',
      reservation_date: validReservation.reservation_date,
      reservation_time: '19:00',
      status: 'Confirmed'
    }]
  });
  const body = {
    ...validReservation,
    table_id: 'T-1',
    expected_updated_at: existing.updated_at
  };
  delete body.id;

  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations/RS-OLD1', {
      method: 'PATCH',
      body
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'RESERVATION_CONFLICT');
  });
  assert.equal(rpcCalls.length, 0);
});

test('duplicate reservations return a conflict and do not report success', async () => {
  const { app } = createQueryClient({
    rpcResults: {
      costtrack_api_save_reservation: {
        data: null,
        error: {
          code: '23505',
          message: 'An active reservation already exists for this contact at that date and time.'
        }
      }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations', { body: validReservation });
    assert.equal(response.status, 409);
    const payload = await response.json();
    assert.equal(payload.code, 'RESERVATION_CONFLICT');
    assert.match(payload.error, /active reservation already exists/i);
  });
});

test('table creation rejects impossible capacities and valid table writes use the API gateway', async () => {
  const invalid = createQueryClient({ role: 'Manager' });
  await withServer(invalid.app, async baseUrl => {
    const response = await request(baseUrl, '/api/tables', {
      body: { id: 'T-1', seats: 1001, table_type: 'Family', area: 'Front', x: 0, y: 0 }
    });
    assert.equal(response.status, 422);
  });
  assert.equal(invalid.rpcCalls.length, 0);

  const table = {
    id: 'T-1',
    seats: 4,
    table_type: 'Family',
    area: 'Front',
    status: 'Available',
    x: 0,
    y: 0,
    guest: '',
    updated_at: '2026-12-16T10:00:00Z'
  };
  const valid = createQueryClient({
    role: 'Manager',
    rpcResults: {
      costtrack_api_save_restaurant_table: { data: table, error: null }
    }
  });
  await withServer(valid.app, async baseUrl => {
    const response = await request(baseUrl, '/api/tables', {
      body: { id: 'T-1', seats: 4, table_type: 'Family', area: 'Front', x: 0, y: 0 }
    });
    assert.equal(response.status, 201);
    assert.deepEqual((await response.json()).table, table);
  });
  assert.equal(valid.rpcCalls[0].name, 'costtrack_api_save_restaurant_table');
});

test('stale-booking resolution is authenticated and uses a service-only wrapper', async () => {
  const result = { reservation_id: 'RS-OLD1', status: 'Cancelled' };
  const { app, rpcCalls } = createQueryClient({
    role: 'Manager',
    rpcResults: {
      costtrack_api_pos_resolve_stale_booking: { data: result, error: null }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/staff/reservations/RS-OLD1/resolve-stale-booking', {
      body: {
        outcome: 'cancel',
        reason: 'Manager verified the old booking.',
        confirm_no_meal: false,
        deposit_action: null,
        deposit_reason: '',
        idempotency_key: 'stale-resolution-1'
      }
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).result, result);
  });
  assert.equal(rpcCalls[0].name, 'costtrack_api_pos_resolve_stale_booking');
  assert.equal(rpcCalls[0].args.actor_user_id, 'staff-1');
});

test('malformed JSON is rejected by the shared API error handler', async () => {
  const { app, rpcCalls } = createQueryClient();
  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/api/staff/reservations`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer staff-token',
        'content-type': 'application/json'
      },
      body: '{"id":'
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'MALFORMED_JSON');
  });
  assert.equal(rpcCalls.length, 0);
});
