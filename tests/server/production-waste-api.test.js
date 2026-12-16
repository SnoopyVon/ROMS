const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { createApp } = require('../../server/app');

const today = new Date(Date.now() + (8 * 60 * 60 * 1000)).toISOString().slice(0, 10);
const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000)
  .toISOString().slice(0, 10);

function createOperationalApp({
  role = 'Chef / Kitchen Staff',
  activeIngredient = { id: 'ING-1', is_active: true },
  rpcResults = {}
} = {}) {
  const calls = [];
  const authClient = {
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
        async maybeSingle() {
          calls.push({
            type: 'lookup',
            table,
            columns: query.columns,
            filter: query.filter
          });
          return { data: table === 'ingredients' ? activeIngredient : null, error: null };
        }
      };
      return query;
    }
  };
  const serviceClient = {
    async rpc(name, args) {
      calls.push({ type: 'rpc', name, args });
      return rpcResults[name] || { data: null, error: null };
    }
  };
  const app = createApp({
    reservationClientFactory: () => ({
      async rpc() {
        return { data: 'unused', error: null };
      }
    }),
    inventoryStaffAuthenticator: async token => token === 'staff-token'
      ? { userId: 'staff-1', role, client: authClient }
      : null,
    serviceRoleClient: serviceClient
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

const validProduction = {
  recipeId: 'REC-1',
  serviceDate: today,
  batches: [{ id: 'BATCH-1', portions: 24 }]
};

const validIngredientWaste = {
  id: 'WASTE-1',
  ingredientId: 'ING-1',
  quantity: 0.5,
  reason: 'Expired',
  productionLogId: null,
  notes: 'Past shelf life'
};

const validPreparedWaste = {
  id: 'PREP-WASTE-1',
  dishName: 'Sisig',
  productionBatchId: 'BATCH-1',
  quantity: 3,
  reason: 'Leftover after service',
  date: today,
  notes: 'Unserved portions'
};

test('production and waste routes require an active staff session and authorized role', async () => {
  const unauthenticated = createOperationalApp();
  await withServer(unauthenticated.app, async baseUrl => {
    const response = await request(baseUrl, '/api/production/batches', {
      body: validProduction,
      token: null
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'AUTHENTICATION_REQUIRED');
  });
  assert.equal(unauthenticated.calls.length, 0);

  const unauthorized = createOperationalApp({ role: 'Inventory Clerk' });
  await withServer(unauthorized.app, async baseUrl => {
    const productionResponse = await request(baseUrl, '/api/production/batches', {
      body: validProduction
    });
    const wasteResponse = await request(baseUrl, '/api/waste/ingredients', {
      body: validIngredientWaste
    });
    assert.equal(productionResponse.status, 403);
    assert.equal(wasteResponse.status, 403);
  });
  assert.equal(unauthorized.calls.length, 0);
});

test('production start rejects invalid portions, dates, and duplicate batch IDs before writes', async () => {
  const { app, calls } = createOperationalApp();
  await withServer(app, async baseUrl => {
    for (const body of [
      { ...validProduction, batches: [{ id: 'BATCH-1', portions: 0 }] },
      { ...validProduction, batches: [{ id: 'BATCH-1', portions: 10001 }] },
      { ...validProduction, serviceDate: '2026-02-30' },
      {
        ...validProduction,
        batches: [
          { id: 'BATCH-1', portions: 12 },
          { id: 'BATCH-1', portions: 24 }
        ]
      }
    ]) {
      const response = await request(baseUrl, '/api/production/batches', { body });
      assert.equal(response.status, 422);
      assert.equal((await response.json()).code, 'VALIDATION_ERROR');
    }
  });
  assert.equal(calls.length, 0);
});

test('production batch start uses the service-only gateway and returns created batches', async () => {
  const expectedBatches = [{ id: 'BATCH-1', recipe_id: 'REC-1', status: 'Cooking' }];
  const { app, calls } = createOperationalApp({
    rpcResults: {
      costtrack_api_start_production_batches: { data: expectedBatches, error: null }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/production/batches', { body: validProduction });
    assert.equal(response.status, 201);
    assert.deepEqual((await response.json()).batches, expectedBatches);
  });
  assert.deepEqual(calls, [{
    type: 'rpc',
    name: 'costtrack_api_start_production_batches',
    args: {
      actor_user_id: 'staff-1',
      recipe_id_value: 'REC-1',
      service_date_value: today,
      batch_ids: validProduction.batches
    }
  }]);
});

test('production completion writes production history only through its gateway', async () => {
  const completedBatch = {
    id: 'BATCH-1',
    production_log_id: 'PROD-BATCH-1',
    status: 'Ready'
  };
  const { app, calls } = createOperationalApp({
    rpcResults: {
      costtrack_api_complete_production_batch: { data: completedBatch, error: null }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/production/batches/BATCH-1/complete');
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).batch, completedBatch);
  });
  assert.deepEqual(calls, [{
    type: 'rpc',
    name: 'costtrack_api_complete_production_batch',
    args: { actor_user_id: 'staff-1', batch_id_value: 'BATCH-1' }
  }]);
});

test('ingredient waste rejects invalid quantities and inactive ingredients before database mutation', async () => {
  const { app, calls } = createOperationalApp({
    rpcResults: {
      costtrack_api_log_waste: {
        data: null,
        error: { code: 'P0001', message: 'Select an active inventory ingredient' }
      }
    }
  });
  await withServer(app, async baseUrl => {
    const invalidQuantity = await request(baseUrl, '/api/waste/ingredients', {
      body: { ...validIngredientWaste, quantity: -1 }
    });
    const zeroQuantity = await request(baseUrl, '/api/waste/ingredients', {
      body: { ...validIngredientWaste, quantity: 0 }
    });
    const missingOtherNote = await request(baseUrl, '/api/waste/ingredients', {
      body: { ...validIngredientWaste, reason: 'Other', notes: '' }
    });
    assert.equal(invalidQuantity.status, 422);
    assert.equal(zeroQuantity.status, 422);
    assert.equal(missingOtherNote.status, 422);

    const invalidIngredient = await request(baseUrl, '/api/waste/ingredients', {
      body: validIngredientWaste
    });
    assert.equal(invalidIngredient.status, 422);
    assert.equal((await invalidIngredient.json()).error, 'Select an active inventory ingredient');
  });
  assert.equal(calls.filter(call => call.type === 'rpc').length, 1);
});

test('valid ingredient waste uses the server-only stock movement wrapper', async () => {
  const savedWaste = {
    id: 'WASTE-1',
    ingredient_id: 'ING-1',
    quantity: 0.5,
    reason: 'Expired',
    waste_date: today,
    recorded_at: '2026-12-16T02:00:00Z'
  };
  const { app, calls } = createOperationalApp({
    rpcResults: {
      costtrack_api_log_waste: { data: savedWaste, error: null }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/waste/ingredients', {
      body: validIngredientWaste
    });
    assert.equal(response.status, 201);
    assert.deepEqual((await response.json()).waste, savedWaste);
  });
  assert.deepEqual(calls.filter(call => call.type === 'rpc'), [{
    type: 'rpc',
    name: 'costtrack_api_log_waste',
    args: {
      actor_user_id: 'staff-1',
      payload: {
        id: 'WASTE-1',
        ingredient_id: 'ING-1',
        quantity: 0.5,
        reason: 'Expired',
        production_log_id: null,
        notes: 'Past shelf life'
      }
    }
  }]);
});

test('prepared-food waste validates reasons, date, and quantity before saving', async () => {
  const { app, calls } = createOperationalApp();
  await withServer(app, async baseUrl => {
    const invalidReason = await request(baseUrl, '/api/waste/prepared-food', {
      body: { ...validPreparedWaste, reason: 'Unknown' }
    });
    const futureDate = await request(baseUrl, '/api/waste/prepared-food', {
      body: { ...validPreparedWaste, date: tomorrow }
    });
    const overflow = await request(baseUrl, '/api/waste/prepared-food', {
      body: { ...validPreparedWaste, quantity: 1000001 }
    });
    const missingOtherNote = await request(baseUrl, '/api/waste/prepared-food', {
      body: { ...validPreparedWaste, reason: 'Other', notes: '' }
    });
    assert.equal(invalidReason.status, 422);
    assert.equal(futureDate.status, 422);
    assert.equal(overflow.status, 422);
    assert.equal(missingOtherNote.status, 422);
  });
  assert.equal(calls.filter(call => call.type === 'rpc').length, 0);
});

test('valid prepared-food waste uses the service-only append-only wrapper', async () => {
  const savedWaste = {
    id: 'PREP-WASTE-1',
    dish_name: 'Sisig',
    production_batch_id: 'BATCH-1',
    production_batch_label: 'Sisig · #1 · 2026-12-16',
    quantity: 3,
    reason: 'Leftover after service',
    waste_date: today,
    recorded_at: '2026-12-16T02:00:00Z',
    recorded_by: 'staff-1',
    notes: 'Unserved portions'
  };
  const { app, calls } = createOperationalApp({
    rpcResults: {
      costtrack_api_log_prepared_food_waste: { data: savedWaste, error: null }
    }
  });
  await withServer(app, async baseUrl => {
    const response = await request(baseUrl, '/api/waste/prepared-food', {
      body: validPreparedWaste
    });
    assert.equal(response.status, 201);
    assert.deepEqual((await response.json()).waste, savedWaste);
  });
  assert.deepEqual(calls, [{
    type: 'rpc',
    name: 'costtrack_api_log_prepared_food_waste',
    args: {
      actor_user_id: 'staff-1',
      payload: {
        id: 'PREP-WASTE-1',
        dish_name: 'Sisig',
        production_batch_id: 'BATCH-1',
        quantity: 3,
        reason: 'Leftover after service',
        waste_date: today,
        notes: 'Unserved portions'
      }
    }
  }]);
});
