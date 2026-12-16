const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { createApp } = require('../../server/app');

const today = new Date().toISOString().slice(0, 10);
const expectedUpdatedAt = '2028-02-29T23:59:00.000Z';

function createInventoryClient({
  role = 'Administrator',
  rpcResult = { data: null, error: null },
  ingredient = { id: 'ING-1', stock: 7, is_active: true },
  batches = []
} = {}) {
  const calls = [];
  const client = {
    async rpc(name, args) {
      calls.push({ type: 'rpc', name, args });
      return rpcResult;
    },
    from(table) {
      const query = {
        select(columns) {
          query.columns = columns;
          return query;
        },
        eq(column, value) {
          query.filter = { column, value };
          return query;
        },
        order(column, options) {
          calls.push({ type: 'select', table, columns: query.columns, order: { column, options } });
          return Promise.resolve({ data: batches, error: null });
        },
        maybeSingle() {
          calls.push({ type: 'select', table, columns: query.columns, filter: query.filter });
          if (table === 'product_categories') {
            return Promise.resolve({ data: [{ name: 'Dry Goods' }], error: null });
          }
          if (table === 'units') {
            return Promise.resolve({ data: [{ abbreviation: 'kg' }], error: null });
          }
          return Promise.resolve({ data: ingredient, error: null });
        },
        then(resolve, reject) {
          calls.push({ type: 'select', table, columns: query.columns, filter: query.filter });
          const data = table === 'product_categories'
            ? [{ name: 'Dry Goods' }]
            : [{ abbreviation: 'kg' }];
          return Promise.resolve({ data, error: null }).then(resolve, reject);
        },
        insert(row) {
          calls.push({ type: 'insert', table, row });
          return {
            select(columns) {
              calls.push({ type: 'select-inserted', table, columns });
              return {
                async single() {
                  return {
                    data: { ...row, count_date: row.count_date || today },
                    error: null
                  };
                }
              };
            }
          };
        }
      };
      return query;
    }
  };
  return {
    calls,
    client,
    authenticateStaff: async token => token === 'staff-token'
      ? { userId: 'staff-1', role, client }
      : null
  };
}

function createTestApp(options = {}) {
  const inventory = createInventoryClient(options);
  const app = createApp({
    reservationClientFactory: () => ({ async rpc() { return { data: 'unused', error: null }; } }),
    inventoryStaffAuthenticator: inventory.authenticateStaff,
    serviceRoleClient: inventory.client,
    ...options
  });
  return { app, calls: inventory.calls };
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

async function request(baseUrl, path, { method = 'POST', body, token = 'staff-token' } = {}) {
  return fetch(`${baseUrl}/api/inventory${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

const validProduct = {
  id: 'ING-NEW',
  name: 'Brown rice',
  category: 'Dry Goods',
  unit: 'kg',
  minimum: 4,
  preferredSupplier: 'Supplier',
  trackExpiry: true,
  shelfLifeDays: 180,
  notes: 'Stored sealed'
};

test('inventory endpoints require an authenticated active staff session', async () => {
  const { app, calls } = createTestApp();
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/products', {
      body: validProduct,
      token: null
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'AUTHENTICATION_REQUIRED');
  });
  assert.equal(calls.length, 0);
});

test('inventory role authorization and product validation happen before writes', async () => {
  const unauthorized = createTestApp({ role: 'Chef / Kitchen Staff' });
  await withServer(unauthorized.app, async baseUrl => {
    const response = await request(baseUrl, '/products', { body: validProduct });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'FORBIDDEN');
  });
  assert.equal(unauthorized.calls.length, 0);

  const { app, calls } = createTestApp();
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/products', {
      body: { ...validProduct, name: '<script>', minimum: -1 }
    });
    assert.equal(response.status, 422);
    const body = await response.json();
    assert.equal(body.code, 'VALIDATION_ERROR');
    assert.ok(body.details.issues.some(issue => issue.field === 'body.name'));
    assert.ok(body.details.issues.some(issue => issue.field === 'body.minimum'));
  });
  assert.equal(calls.length, 0);
});

test('product creation validates active references and calls the server-only product wrapper', async () => {
  const product = {
    id: 'ING-NEW',
    name: 'Brown rice',
    category: 'Dry Goods',
    unit: 'kg',
    cost: 0,
    stock: 0,
    minimum: 4,
    preferred_supplier: 'Supplier',
    track_expiry: true,
    notes: 'Stored sealed',
    is_active: true,
    updated_at: expectedUpdatedAt
  };
  const { app, calls } = createTestApp({ rpcResult: { data: product, error: null } });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/products', { body: validProduct });
    assert.equal(response.status, 201);
    assert.deepEqual((await response.json()).product, product);
  });

  const rpc = calls.find(call => call.type === 'rpc');
  assert.equal(rpc.name, 'costtrack_api_save_product');
  assert.deepEqual(rpc.args, {
    actor_user_id: 'staff-1',
    payload: {
      id: 'ING-NEW',
      name: 'Brown rice',
      category: 'Dry Goods',
      unit: 'kg',
      minimum: 4,
      preferred_supplier: 'Supplier',
      track_expiry: true,
      shelf_life_days: 180,
      notes: 'Stored sealed'
    },
    expected_updated_at: null
  });
  assert.equal(Object.hasOwn(rpc.args.payload, 'stock'), false);
  assert.equal(Object.hasOwn(rpc.args.payload, 'cost'), false);
});

test('product updates use the URL ID and optimistic version guard', async () => {
  const product = { id: 'ING-1', name: 'Brown rice', updated_at: expectedUpdatedAt };
  const { app, calls } = createTestApp({ rpcResult: { data: product, error: null } });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/products/ING-1', {
      method: 'PATCH',
      body: { ...validProduct, id: undefined, expectedUpdatedAt }
    });
    assert.equal(response.status, 200);
  });
  const rpc = calls.find(call => call.type === 'rpc');
  assert.equal(rpc.args.payload.id, 'ING-1');
  assert.equal(rpc.args.expected_updated_at, expectedUpdatedAt);
  assert.equal(rpc.name, 'costtrack_api_save_product');
  assert.equal(rpc.args.actor_user_id, 'staff-1');
});

test('receiving rejects malformed quantities, duplicate lines, and invalid dates before RPC calls', async () => {
  const { app, calls } = createTestApp({ role: 'Inventory Clerk' });
  const body = {
    supplierName: 'Supplier',
    invoiceNumber: 'INV-1',
    invoiceDate: today,
    receivedDate: today,
    lines: [{
      id: 'LINE-1',
      ingredientId: 'ING-1',
      quantity: -2,
      unitCost: 1.1234567,
      expirationDate: '2027-02-29'
    }]
  };
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/receiving', { body });
    assert.equal(response.status, 422);
    const result = await response.json();
    assert.equal(result.code, 'VALIDATION_ERROR');
    assert.ok(result.details.issues.some(issue => issue.field === 'body.lines.0.quantity'));
    assert.ok(result.details.issues.some(issue => issue.field === 'body.lines.0.unitCost'));
    assert.ok(result.details.issues.some(issue => issue.field === 'body.lines.0.expirationDate'));
  });
  assert.equal(calls.length, 0);
});

test('valid receiving maps to the transactional receipt RPC', async () => {
  const { app, calls } = createTestApp({
    role: 'Inventory Clerk',
    rpcResult: { data: { invoice_number: 'INV-1', line_count: 1 }, error: null }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/receiving', {
      body: {
        supplierName: 'Supplier',
        invoiceNumber: 'INV-1',
        invoiceDate: today,
        receivedDate: today,
        note: 'Delivery',
        lines: [{
          id: 'LINE-1',
          ingredientId: 'ING-1',
          quantity: 3.125,
          unitCost: 12.345678,
          batchCode: 'LOT-1',
          expirationDate: today
        }]
      }
    });
    assert.equal(response.status, 201);
  });
  const rpc = calls.find(call => call.type === 'rpc');
  assert.equal(rpc.name, 'costtrack_api_receive_delivery');
  assert.equal(rpc.args.actor_user_id, 'staff-1');
  assert.deepEqual(rpc.args.payload.lines[0], {
    id: 'LINE-1',
    ingredient_id: 'ING-1',
    quantity: 3.125,
    unit_cost: 12.345678,
    batch_code: 'LOT-1',
    expiration_date: today
  });
});

test('receiving rejects overflows and invalid line relationships before database writes', async () => {
  const { app, calls } = createTestApp({ role: 'Manager' });
  const line = {
    id: 'LINE-1',
    ingredientId: 'ING-1',
    quantity: 1,
    unitCost: 1,
    expirationDate: today
  };
  await withServer(app, async baseUrl => {
    const overflow = await request(baseUrl, '/receiving', {
      body: {
        supplierName: 'Supplier',
        invoiceNumber: 'INV-1',
        invoiceDate: today,
        receivedDate: today,
        lines: [{ ...line, quantity: 1000001, unitCost: 1000000001 }]
      }
    });
    assert.equal(overflow.status, 422);

    const duplicateLineIds = await request(baseUrl, '/receiving', {
      body: {
        supplierName: 'Supplier',
        invoiceNumber: 'INV-2',
        invoiceDate: today,
        receivedDate: today,
        lines: [line, { ...line, ingredientId: 'ING-2' }]
      }
    });
    assert.equal(duplicateLineIds.status, 422);
    assert.ok((await duplicateLineIds.json()).details.issues
      .some(issue => issue.code === 'DUPLICATE_ID'));

    const oldExpiration = await request(baseUrl, '/receiving', {
      body: {
        supplierName: 'Supplier',
        invoiceNumber: 'INV-3',
        invoiceDate: today,
        receivedDate: today,
        lines: [{ ...line, expirationDate: '2000-01-01' }]
      }
    });
    assert.equal(oldExpiration.status, 422);
    assert.ok((await oldExpiration.json()).details.issues
      .some(issue => issue.field === 'body.lines.0.expirationDate'));
  });
  assert.equal(calls.length, 0);
});

test('stock adjustment uses the server-only atomic stock-count RPC', async () => {
  const { app, calls } = createTestApp({
    role: 'Inventory Clerk',
    rpcResult: {
      data: {
        id: 'ADJ-1',
        ingredient_id: 'ING-1',
        expected: 7,
        actual: 5,
        count_date: today
      },
      error: null
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/adjustments', {
      body: { id: 'ADJ-1', ingredientId: 'ING-1', actual: 5 }
    });
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.adjustment.expected, 7);
    assert.equal(result.adjustment.actual, 5);
  });
  const rpc = calls.find(call => call.type === 'rpc');
  assert.equal(rpc.name, 'costtrack_api_record_stock_count');
  assert.deepEqual(rpc.args, {
    actor_user_id: 'staff-1',
    count_id: 'ADJ-1',
    ingredient_id_value: 'ING-1',
    actual_value: 5
  });
});

test('product lifecycle operations use the server-only wrapper', async () => {
  const lifecycleResult = {
    action: 'inspect',
    product_id: 'ING-1',
    is_active: true,
    is_used: false,
    usage: {},
    active_recipes: []
  };
  const { app, calls } = createTestApp({
    rpcResult: { data: lifecycleResult, error: null }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/products/ING-1/lifecycle', {
      body: { action: 'inspect' }
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).result, lifecycleResult);
  });
  const rpc = calls.find(call => call.type === 'rpc');
  assert.equal(rpc.name, 'costtrack_api_product_lifecycle');
  assert.deepEqual(rpc.args, {
    actor_user_id: 'staff-1',
    action_value: 'inspect',
    product_id_value: 'ING-1',
    reason_value: null
  });
});

test('batch management reads only authorized batch data through the API', async () => {
  const batches = [{
    id: 'BATCH-1',
    product_id: 'ING-1',
    batch_code: 'LOT-1',
    quantity_remaining: 2,
    expiration_date: null,
    received_date: today,
    status: 'Active',
    created_at: expectedUpdatedAt,
    updated_at: expectedUpdatedAt
  }];
  const { app, calls } = createTestApp({ role: 'Chef / Kitchen Staff', batches });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/batches', { method: 'GET' });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).batches, batches);
  });
  assert.ok(calls.some(call => call.type === 'select' && call.table === 'inventory_batches'));
});

test('database conflicts are returned as safe conflict errors', async () => {
  const { app } = createTestApp({
    rpcResult: {
      data: null,
      error: { code: '40001', message: 'private database details' }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/products', { body: validProduct });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      success: false,
      code: 'CONCURRENT_MODIFICATION',
      error: 'This product changed in another session. Reload before saving.'
    });
  });
});
