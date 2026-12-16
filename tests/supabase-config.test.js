const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const configSource = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'supabase-config.js'), 'utf8');

function loadSupabaseRecord(rpc, clientOverrides = {}, hash = '', fetchImpl, realtimePublisher) {
  const timers = new Map();
  let nextTimerId = 0;
  const defaultFetch = async (url, options = {}) => {
    const pathname = new URL(url).pathname;
    const respond = (data, ok = true) => ({
      ok,
      async json() {
        return data;
      }
    });
    const readRpc = async (name, args) => {
      const request = rpc(name, args);
      return typeof request?.abortSignal === 'function'
        ? request.abortSignal(options.signal)
        : request;
    };

    if (pathname === '/api/admin/user-management'
      && typeof clientOverrides.functions?.invoke === 'function') {
      const result = await clientOverrides.functions.invoke('invite-user', {
        body: JSON.parse(options.body),
        signal: options.signal
      });
      if (result.error) {
        let payload = { error: result.error.message || 'The administrative request failed.' };
        if (typeof result.error.context?.clone === 'function') {
          try {
            payload = await result.error.context.clone().json();
          } catch {
            payload = { error: result.error.message || 'The administrative request failed.' };
          }
        }
        return respond(payload, false);
      }
      return respond(result.data);
    }

    if (pathname === '/api/admin/verification-evidence') {
      const storage = clientOverrides.storage?.from?.('verification-evidence');
      if (!storage) return respond({ error: 'Storage is unavailable.' }, false);
      const paths = JSON.parse(options.body).paths;
      const result = await storage.remove(paths);
      return result.error
        ? respond({ error: result.error.message }, false)
        : respond({ removedCount: paths.length });
    }

    const evidenceMatch = /^\/api\/admin\/verification-evidence\/([^/]+)\/(id|selfie)$/.exec(pathname);
    if (evidenceMatch) {
      const auth = clientOverrides.auth;
      const user = auth?.getUser
        ? await auth.getUser()
        : { data: { user: { id: '9a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c' } }, error: null };
      const folderId = evidenceMatch[1];
      const kind = evidenceMatch[2];
      const contentType = options.headers['Content-Type'];
      const fileName = kind === 'id' && contentType === 'image/png' ? 'id.png'
        : kind === 'id' ? 'id.jpg' : 'selfie.jpg';
      const path = `${user.data.user.id}/${folderId}/${fileName}`;
      const storage = clientOverrides.storage?.from?.('verification-evidence');
      if (!storage) return respond({ error: 'Storage is unavailable.' }, false);
      const result = await storage.upload(path, options.body, {
        contentType,
        upsert: false
      });
      return result.error
        ? respond({ error: result.error.message }, false)
        : respond({ path });
    }

    if (pathname.endsWith('/role') && options.method === 'PATCH') {
      const result = await readRpc('costtrack_api_update_profile_role', {
        actor_user_id: '9a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c',
        target_user_id: pathname.split('/').slice(-2, -1)[0],
        new_role: JSON.parse(options.body).role,
        reason: JSON.parse(options.body).reason
      });
      return result?.error
        ? respond({ error: result.error.message, code: result.error.code }, false)
        : respond({ changed: result?.data });
    }

    const settingMatch = /^\/api\/admin\/pos-settings\/([^/]+)$/.exec(pathname);
    if (settingMatch && options.method === 'PATCH') {
      const result = await readRpc('costtrack_api_update_pos_setting', {
        actor_user_id: '9a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c',
        setting_key_value: decodeURIComponent(settingMatch[1]),
        setting_value_value: JSON.parse(options.body).value
      });
      return result?.error
        ? respond({ error: result.error.message, code: result.error.code }, false)
        : respond({ setting: result?.data });
    }

    const notificationRoutes = {
      '/api/notifications/read-state': ['costtrack_api_notification_read_keys', null],
      '/api/notifications/resolved-state': ['costtrack_api_notification_resolved_keys', null],
      '/api/notifications/read': ['costtrack_api_mark_notifications_read', 'read'],
      '/api/notifications/unread': ['costtrack_api_mark_notifications_unread', 'unread'],
      '/api/notifications/resolve': ['costtrack_api_resolve_notifications', 'resolve'],
      '/api/notifications/pos-refresh': ['costtrack_api_refresh_pos_notifications', 'refresh']
    };
    const notificationRoute = notificationRoutes[pathname];
    if (notificationRoute) {
      const [name, action] = notificationRoute;
      const body = options.body ? JSON.parse(options.body) : {};
      const args = { actor_user_id: '9a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c' };
      if (action && ['read', 'unread', 'resolve'].includes(action)) {
        args.notification_keys = body.notification_keys;
      }
      const result = await readRpc(name, args);
      if (result?.error) {
        return respond({ error: result.error.message, code: result.error.code }, false);
      }
      if (action === 'read' || action === 'unread' || action === 'resolve') {
        return respond({ updatedCount: result?.data });
      }
      if (action === 'refresh') return respond({ createdCount: result?.data });
      return respond({ keys: result?.data });
    }

    return respond({});
  };
  const mockWindow = {
    location: { hash },
    ROMS_API_BASE_URL: 'http://localhost:3000/',
    setTimeout(callback, delay) {
      assert.equal(delay, 15000);
      const id = ++nextTimerId;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    supabase: {
      createClient() {
        const defaultAuth = {
          async getSession() {
            return { data: { session: { access_token: 'staff-token' } }, error: null };
          },
          async getUser() {
            return {
              data: { user: { id: '9a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c' } },
              error: null
            };
          }
        };
        const { auth: overrideAuth, ...otherOverrides } = clientOverrides;
        return {
          rpc,
          auth: { ...defaultAuth, ...overrideAuth },
          ...otherOverrides
        };
      }
    }
  };
  if (realtimePublisher) {
    mockWindow.romsRealtime = { publishChange: realtimePublisher };
  }
  vm.runInNewContext(configSource, {
    window: mockWindow,
    AbortController,
    URLSearchParams,
    fetch: fetchImpl || defaultFetch,
    crypto: { randomUUID: () => '8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c' }
  });
  return {
    record: mockWindow.supabaseRecord,
    timers,
    inviteLink: mockWindow.costTrackInviteLink,
    inviteRoles: mockWindow.costTrackInviteRoles,
    accountRoles: mockWindow.costTrackCreateAccountRoles
  };
}

test('captures an Auth invitation link before the Supabase client consumes its URL fragment', () => {
  const { inviteLink } = loadSupabaseRecord(
    () => ({}),
    {},
    '#access_token=invite-token&type=invite'
  );
  assert.equal(inviteLink, true);
  assert.equal(loadSupabaseRecord(() => ({}), {}, '#type=recovery').inviteLink, false);
});

test('creates an active account only through the verified account service', async () => {
  let request;
  const { record, accountRoles } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke(name, options) {
        request = { name, body: options.body };
        return {
          data: {
            profile_id: 'profile-1',
            verification_record_id: 'verification-1',
            status: 'Active'
          },
          error: null
        };
      }
    }
  });

  const result = await record.createUserAccount({
    email: 'staff@example.com',
    fullName: 'Staff Member',
    role: 'Administrator',
    password: 'a secure password',
    verificationRecord: { face_match_result: 'match' }
  });

  assert.equal(result.status, 'Active');
  assert.equal(request.name, 'invite-user');
  assert.equal(request.body.action, 'create_account');
  assert.equal(request.body.role, 'Administrator');
  assert.equal(request.body.password, 'a secure password');
  assert.equal(request.body.verification_record.face_match_result, 'match');
  assert.deepEqual(Array.from(accountRoles), [
    'Administrator',
    'Manager',
    'Receptionist',
    'Inventory Clerk',
    'Chef / Kitchen Staff'
  ]);
});

test('active user loading excludes pending and cancelled profiles while retaining deactivated accounts', async () => {
  const query = {};
  const { record } = loadSupabaseRecord(() => ({}), {
    from(table) {
      query.table = table;
      return {
        select(columns) {
          query.columns = columns;
          return this;
        },
        in(column, values) {
          query.filter = { column, values };
          return this;
        },
        order(column) {
          query.order = column;
          return Promise.resolve({
            data: [{
              id: 'user-1',
              full_name: 'Staff User',
              email: 'staff@example.com',
              role: 'Manager',
              account_status: 'Deactivated',
              updated_at: '2026-11-18T12:00:00Z'
            }],
            error: null
          });
        }
      };
    }
  });

  assert.deepEqual(JSON.parse(JSON.stringify(await record.load('users'))), [{
    id: 'user-1',
    name: 'Staff User',
    email: 'staff@example.com',
    role: 'Manager',
    accountStatus: 'Deactivated',
    updatedAt: '2026-11-18T12:00:00Z'
  }]);
  assert.equal(query.table, 'profiles');
  assert.equal(query.columns, 'id,email,full_name,role,account_status,updated_at');
  assert.deepEqual(JSON.parse(JSON.stringify(query.filter)), {
    column: 'account_status',
    values: ['Active', 'Deactivated']
  });
  assert.equal(query.order, 'full_name');
});

test('activity log loading selects only the signed-in user and omits record snapshots', async () => {
  const query = {};
  const { record } = loadSupabaseRecord(() => ({}), {
    auth: {
      async getUser() {
        return { data: { user: { id: 'actor-1' } }, error: null };
      }
    },
    from(table) {
      query.table = table;
      return {
        select(columns) {
          query.columns = columns;
          return this;
        },
        eq(column, value) {
          query.filter = { column, value };
          return this;
        },
        order(column, options) {
          query.order = { column, options };
          return Promise.resolve({
            data: [{
              id: 'log-1',
              actor_id: 'actor-1',
              table_name: 'ingredients',
              record_id: 'ingredient-1',
              action: 'UPDATE',
              occurred_at: '2026-11-18T12:00:00Z'
            }],
            error: null
          });
        }
      };
    }
  });

  assert.deepEqual(JSON.parse(JSON.stringify(await record.load('auditLogs'))), [{
    id: 'log-1',
    actorId: 'actor-1',
    tableName: 'ingredients',
    recordId: 'ingredient-1',
    action: 'UPDATE',
    occurredAt: '2026-11-18T12:00:00Z'
  }]);
  assert.equal(query.table, 'audit_logs');
  assert.equal(query.columns, 'id,actor_id,table_name,record_id,action,occurred_at');
  assert.deepEqual(JSON.parse(JSON.stringify(query.filter)), {
    column: 'actor_id',
    value: 'actor-1'
  });
  assert.deepEqual(JSON.parse(JSON.stringify(query.order)), {
    column: 'occurred_at',
    options: { ascending: false }
  });
});

test('account lifecycle adapters invoke the protected Edge Function actions', async () => {
  const calls = [];
  const { record } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke(name, options) {
        calls.push({ name, body: options.body });
        if (options.body.action === 'cancel') {
          return {
            data: { invitation_id: 'invite-1', status: 'Cancelled', account_removed: true },
            error: null
          };
        }
        if (options.body.action === 'remove_user') {
          return {
            data: { user_id: 'user-1', status: 'Removed', auth_removed: true },
            error: null
          };
        }
        return { data: { user_id: 'user-1', status: 'Deactivated' }, error: null };
      }
    }
  });

  assert.equal((await record.setUserAccountStatus('user-1', 'Deactivated', 'Staff left')).status, 'Deactivated');
  assert.equal((await record.cancelUserInvitation('invite-1')).account_removed, true);
  assert.equal((await record.removeUserAccount('user-1')).status, 'Removed');
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    {
      name: 'invite-user',
      body: { action: 'deactivate', user_id: 'user-1', reason: 'Staff left' }
    },
    {
      name: 'invite-user',
      body: { action: 'cancel', invitation_id: 'invite-1' }
    },
    {
      name: 'invite-user',
      body: { action: 'remove_user', user_id: 'user-1' }
    }
  ]);
  await assert.rejects(record.setUserAccountStatus('user-1', 'Pending'), /valid user account status/);
  await assert.rejects(
    record.setUserAccountStatus('user-1', 'Deactivated'),
    /reason is required/
  );
});

test('removeUserAccount validates its request and rejects incomplete service responses', async () => {
  const { record: invalidResponse } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke() {
        return { data: { user_id: 'user-1', status: 'Removed' }, error: null };
      }
    }
  });
  await assert.rejects(invalidResponse.removeUserAccount('user-1'), /invalid removal response/);
  await assert.rejects(invalidResponse.removeUserAccount('  '), /A user account is required/);
});

test('cancellation adapter rejects incomplete account-cleanup responses', async () => {
  const { record } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke() {
        return { data: { invitation_id: 'invite-1', status: 'Cancelled' }, error: null };
      }
    }
  });

  await assert.rejects(
    record.cancelUserInvitation('invite-1'),
    /invitation management service returned an invalid response/
  );
});

test('wasteServerTime uses the guarded server-time RPC and clears its timeout', async () => {
  let call;
  const expected = '2026-11-17T22:18:00.000Z';
  const { record, timers } = loadSupabaseRecord((name) => {
    call = name;
    return {
      abortSignal() {
        return Promise.resolve({ data: expected, error: null });
      }
    };
  });

  assert.equal(await record.wasteServerTime(), expected);
  assert.equal(call, 'costtrack_waste_server_time');
  assert.equal(timers.size, 0);
});

test('markTableAvailable uses the authenticated table gateway', async () => {
  let request;
  const { record } = loadSupabaseRecord(() => {
    throw new Error('Table cleaning must use the Express API.');
  }, {
    auth: {
      async getSession() {
        return { data: { session: { access_token: 'staff-token' } }, error: null };
      }
    }
  }, '', async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({ cleaned: true }) };
  });

  assert.equal(await record.markTableAvailable('T-12'), true);
  assert.equal(request.url, 'http://localhost:3000/api/tables/T-12/clean');
  assert.equal(request.options.method, 'POST');
  await assert.rejects(record.markTableAvailable('  '), /A table is required/);

  const invalidResult = loadSupabaseRecord(() => {
    throw new Error('Table cleaning must use the Express API.');
  }, {
    auth: {
      async getSession() {
        return { data: { session: { access_token: 'staff-token' } }, error: null };
      }
    }
  }, '', async () => ({ ok: true, json: async () => ({ cleaned: false }) }));
  await assert.rejects(
    invalidResult.record.markTableAvailable('T-12'),
    /invalid table-cleaning result/
  );
});

test('updateUserRole calls the protected Express API and returns its changed result', async () => {
  let call;
  const { record } = loadSupabaseRecord((name, args) => {
    call = { name, args };
    return Promise.resolve({ data: true, error: null });
  });

  assert.equal(await record.updateUserRole('user-1', 'Manager', 'Role review'), true);
  assert.equal(call.name, 'costtrack_api_update_profile_role');
  assert.equal(call.args.actor_user_id, '9a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c');
  assert.equal(call.args.target_user_id, 'user-1');
  assert.equal(call.args.new_role, 'Manager');
  assert.equal(call.args.reason, 'Role review');
});

test('updateUserRole preserves API errors and rejects invalid or unchanged results', async () => {
  const failed = loadSupabaseRecord(() => Promise.resolve({
    data: null,
    error: { message: 'Only Administrators may change user roles' }
  }));
  await assert.rejects(
    failed.record.updateUserRole('user-1', 'Manager', 'Role review'),
    /Only Administrators may change user roles/
  );

  const unchanged = loadSupabaseRecord(() => Promise.resolve({ data: false, error: null }));
  assert.equal(await unchanged.record.updateUserRole('user-1', 'Manager', 'Role review'), false);

  const invalid = loadSupabaseRecord(() => Promise.resolve({ data: null, error: null }));
  await assert.rejects(
    invalid.record.updateUserRole('user-1', 'Manager', 'Role review'),
    /invalid role update result/
  );

  await assert.rejects(
    invalid.record.updateUserRole('user-1', 'Manager'),
    /reason is required/
  );
});

test('ingredient waste uses the authenticated backend and maps its server timestamp', async () => {
  let requestUrl;
  let requestOptions;
  const savedAt = '2026-11-17T22:18:00.123Z';
  const { record } = loadSupabaseRecord(
    () => {
      throw new Error('Waste writes must not call Supabase RPCs directly.');
    },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return {
        ok: true,
        async json() {
          return {
            waste: {
              id: 'WASTE-1',
              ingredient_id: 'ING-1',
              quantity: 0.5,
              reason: 'Expired',
              waste_date: '2026-11-18',
              recorded_at: savedAt,
              production_log_id: null,
              notes: ''
            }
          };
        }
      }
    }
  );

  const saved = await record.upsert('wasteLogs', {
    id: 'WASTE-1',
    ingredientId: 'ING-1',
    quantity: 0.5,
    reason: 'Expired',
    recordedAt: '1900-01-01T00:00:00.000Z',
    notes: ''
  });

  assert.equal(requestUrl, 'http://localhost:3000/api/waste/ingredients');
  assert.equal(requestOptions.method, 'POST');
  assert.equal(requestOptions.headers.Authorization, 'Bearer staff-token');
  assert.deepEqual(JSON.parse(requestOptions.body), {
    id: 'WASTE-1',
    ingredientId: 'ING-1',
    quantity: 0.5,
    reason: 'Expired',
    productionLogId: null,
    notes: ''
  });
  assert.equal(saved.recordedAt, savedAt);
  assert.equal(saved.date, '2026-11-18');
});

test('prepared-food waste uses the authenticated backend and maps the returned record', async () => {
  let requestUrl;
  let requestOptions;
  const savedAt = '2026-11-18T22:18:00.123Z';
  const { record } = loadSupabaseRecord(
    () => {
      throw new Error('Prepared-food waste writes must not call Supabase RPCs directly.');
    },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return {
        ok: true,
        async json() {
          return {
            waste: {
              id: 'PREP-WASTE-1',
              dish_name: 'Sisig',
              production_batch_id: 'BATCH-1',
              production_batch_label: 'Sisig · #1 · 2026-11-18',
              quantity: 3,
              reason: 'Leftover after service',
              waste_date: '2026-11-18',
              recorded_at: savedAt,
              recorded_by: 'USER-1',
              notes: ''
            }
          };
        }
      }
    }
  );

  const saved = await record.upsert('preparedFoodWasteLogs', {
    id: 'PREP-WASTE-1',
    dishName: 'Sisig',
    productionBatchId: 'BATCH-1',
    quantity: 3,
    reason: 'Leftover after service',
    date: '2026-11-18',
    notes: ''
  });

  assert.equal(requestUrl, 'http://localhost:3000/api/waste/prepared-food');
  assert.equal(requestOptions.method, 'POST');
  assert.deepEqual(JSON.parse(requestOptions.body), {
    id: 'PREP-WASTE-1',
    dishName: 'Sisig',
    productionBatchId: 'BATCH-1',
    quantity: 3,
    reason: 'Leftover after service',
    date: '2026-11-18',
    notes: ''
  });
  assert.equal(saved.productionBatchLabel, 'Sisig · #1 · 2026-11-18');
  assert.equal(saved.recordedAt, savedAt);
  assert.equal(saved.recordedBy, 'USER-1');
  assert.equal(saved.date, '2026-11-18');
});

test('browser adapters block direct production and waste history mutation paths', async () => {
  const { record } = loadSupabaseRecord(() => {
    throw new Error('Append-only history writes must not call Supabase directly.');
  });
  await assert.rejects(record.upsert('productionLogs', {
    id: 'PROD-1',
    recipeId: 'REC-1',
    quantity: 1,
    date: '2026-11-18'
  }), /production API/);
  for (const collection of ['productionLogs', 'wasteLogs', 'preparedFoodWasteLogs']) {
    await assert.rejects(record.remove(collection, 'LOG-1'), /append-only/);
  }
});

test('product creation uses the authenticated inventory API and omits stock and cost inputs', async () => {
  let request;
  const { record } = loadSupabaseRecord(
    () => {
      throw new Error('Product saves must not call Supabase directly.');
    },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        async json() {
          return {
            product: {
              id: 'ING-1',
              name: 'Brown rice',
              category: 'Dry Goods',
              unit: 'kg',
              cost: 0,
              stock: 0,
              minimum: 2,
              preferred_supplier: '',
              track_expiry: false,
              notes: '',
              is_active: true,
              updated_at: '2026-11-18T12:00:00Z'
            }
          };
        }
      };
    }
  );

  await record.upsert('ingredients', {
    id: 'ING-1',
    name: 'Brown rice',
    category: 'Dry Goods',
    unit: 'kg',
    minimum: 2,
    stock: 100,
    cost: 999,
    trackExpiry: false
  });

  assert.equal(request.url, 'http://localhost:3000/api/inventory/products');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers.Authorization, 'Bearer staff-token');
  const body = JSON.parse(request.options.body);
  assert.equal(body.id, 'ING-1');
  assert.equal(Object.hasOwn(body, 'stock'), false);
  assert.equal(Object.hasOwn(body, 'cost'), false);
});

test('inventory receiving publishes a minimal change signal only after the API succeeds', async () => {
  const events = [];
  let request;
  const { record } = loadSupabaseRecord(
    () => {
      throw new Error('Receiving must not call Supabase directly.');
    },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        async json() {
          return { receipt: { invoice_number: 'INV-1', line_count: 1 } };
        }
      };
    },
    (...event) => events.push(event)
  );

  const result = await record.receiveDelivery({
    supplierName: 'Supplier',
    invoiceNumber: 'INV-1',
    invoiceDate: '2026-11-18',
    receivedDate: '2026-11-18',
    lines: [{
      id: 'LINE-1',
      ingredientId: 'ING-1',
      quantity: 2,
      unitCost: 1.5
    }]
  });

  assert.deepEqual(JSON.parse(JSON.stringify(result)), { invoice_number: 'INV-1', line_count: 1 });
  assert.equal(request.url, 'http://localhost:3000/api/inventory/receiving');
  assert.equal(request.options.headers.Authorization, 'Bearer staff-token');
  assert.equal(JSON.parse(request.options.body).lines[0].ingredientId, 'ING-1');
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    ['inventory-updated', 'received', null]
  ]);
});

test('batch reads use the authenticated inventory API rather than direct PostgREST access', async () => {
  let request;
  const { record } = loadSupabaseRecord(() => ({
    from() {
      throw new Error('Batch reads must not query Supabase directly.');
    }
  }), {
    auth: {
      async getSession() {
        return { data: { session: { access_token: 'staff-token' } }, error: null };
      }
    }
  }, '', async (url, options) => {
    request = { url, options };
    return {
      ok: true,
      async json() {
        return {
          batches: [{
            id: 'BATCH-1',
            product_id: 'ING-1',
            batch_code: 'LOT-1',
            quantity_remaining: 3,
            received_date: '2026-11-18',
            status: 'Active'
          }]
        };
      }
    };
  });

  assert.deepEqual(JSON.parse(JSON.stringify(await record.load('inventoryBatches'))), [{
    id: 'BATCH-1',
    productId: 'ING-1',
    batchCode: 'LOT-1',
    quantityRemaining: 3,
    expirationDate: '',
    receivedDate: '2026-11-18',
    status: 'Active',
    createdAt: null,
    updatedAt: null
  }]);
  assert.equal(request.url, 'http://localhost:3000/api/inventory/batches');
  assert.equal(request.options.method, 'GET');
  assert.equal(request.options.headers.Authorization, 'Bearer staff-token');
});

test('stock-count adapter uses authenticated Express API and publishes only after success', async () => {
  let request;
  const events = [];
  const { record } = loadSupabaseRecord(
    () => {
      throw new Error('Stock counts must not write directly to Supabase.');
    },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        async json() {
          return {
            adjustment: {
              id: 'ADJ-1',
              ingredient_id: 'ING-1',
              expected: 7,
              actual: 5,
              count_date: '2026-11-18'
            }
          };
        }
      };
    },
    (...event) => events.push(event)
  );
  const result = await record.recordInventoryAdjustment({
    id: 'ADJ-1',
    ingredientId: 'ING-1',
    actual: 5,
    date: '2026-11-18'
  });
  assert.equal(result.expected, 7);
  assert.equal(request.url, 'http://localhost:3000/api/inventory/adjustments');
  assert.deepEqual(JSON.parse(request.options.body), {
    id: 'ADJ-1',
    ingredientId: 'ING-1',
    actual: 5,
    countDate: '2026-11-18'
  });
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    ['inventory-updated', 'count-adjusted', 'ING-1']
  ]);
});

test('failed inventory API requests do not publish realtime change signals', async () => {
  const events = [];
  const { record } = loadSupabaseRecord(
    () => {
      throw new Error('Receiving must not call Supabase directly.');
    },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async () => ({
      ok: false,
      async json() {
        return { success: false, code: 'VALIDATION_ERROR', error: 'write failed' };
      }
    }),
    (...event) => events.push(event)
  );

  await assert.rejects(record.receiveDelivery({
    supplierName: 'Supplier',
    invoiceNumber: 'INV-1',
    invoiceDate: '2026-11-18',
    receivedDate: '2026-11-18',
    lines: []
  }), /write failed/);
  assert.deepEqual(events, []);
});

test('production batch start publishes its inventory change signal after success', async () => {
  const events = [];
  let requestUrl;
  let requestOptions;
  const { record } = loadSupabaseRecord(
    () => {
      throw new Error('Production writes must not call Supabase RPCs directly.');
    },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return {
        ok: true,
        async json() {
          return { batches: [{ id: 'batch-1' }] };
        }
      };
    },
    (...event) => events.push(event)
  );

  const requestedBatches = [{ id: 'batch-1', portions: 24 }];
  const batches = await record.startProductionBatches('recipe-1', '2026-11-18', requestedBatches);

  assert.equal(requestUrl, 'http://localhost:3000/api/production/batches');
  assert.equal(requestOptions.method, 'POST');
  assert.equal(requestOptions.headers.Authorization, 'Bearer staff-token');
  assert.deepEqual(JSON.parse(requestOptions.body), {
    recipeId: 'recipe-1',
    serviceDate: '2026-11-18',
    batches: requestedBatches
  });
  assert.deepEqual(JSON.parse(JSON.stringify(batches)), [{ id: 'batch-1' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    ['inventory-updated', 'production-consumed', null]
  ]);
});

test('production batch completion uses the backend and publishes the stock change after success', async () => {
  const events = [];
  let requestUrl;
  const { record } = loadSupabaseRecord(
    () => {
      throw new Error('Production completion must not call Supabase RPCs directly.');
    },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async url => {
      requestUrl = url;
      return {
        ok: true,
        async json() {
          return { batch: { id: 'batch-1', batch_number: 2, status: 'Ready' } };
        }
      };
    },
    (...event) => events.push(event)
  );

  const batch = await record.completeProductionBatch('batch-1');
  assert.equal(requestUrl, 'http://localhost:3000/api/production/batches/batch-1/complete');
  assert.deepEqual(JSON.parse(JSON.stringify(batch)), { id: 'batch-1', batch_number: 2, status: 'Ready' });
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    ['inventory-updated', 'production-completed', 'batch-1']
  ]);
});

test('opening and closing shifts call the authenticated backend and publish targeted POS signals', async () => {
  const events = [];
  const requests = [];
  const { record } = loadSupabaseRecord(
    () => { throw new Error('Shift writes must not call Supabase RPC directly.'); },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      requests.push({ url, options });
      return {
        ok: true,
        async json() {
          return url.endsWith('/close')
            ? { shift: { id: 'shift-1', status: 'Closed' }, blocked: false }
            : { shift: { id: 'shift-1', status: 'Open' } };
        }
      };
    },
    (...event) => events.push(event)
  );

  await record.posOpenShift(100, 'Opening');
  await record.posCloseShift('shift-1', 105, 'Closing');

  assert.equal(requests[0].url, 'http://localhost:3000/api/pos/shifts');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer staff-token');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    openingCash: 100,
    notes: 'Opening'
  });
  assert.equal(requests[1].url, 'http://localhost:3000/api/pos/shifts/shift-1/close');
  assert.deepEqual(JSON.parse(requests[1].options.body), {
    countedCash: 105,
    notes: 'Closing'
  });
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    ['pos-updated', 'shift-opened', 'shift-1'],
    ['pos-updated', 'shift-closed', 'shift-1']
  ]);
});

test('browser POS financial adapters contain no direct write RPC calls', () => {
  for (const functionName of [
    'pos_open_shift',
    'pos_close_shift',
    'pos_record_cash_movement',
    'pos_save_bill_phase3',
    'pos_close_bill_phase3',
    'pos_request_bill_void_phase3',
    'pos_decide_bill_approval_phase3',
    'pos_seat_and_open_walkin'
  ]) {
    assert.doesNotMatch(
      configSource,
      new RegExp(`rpc\\(['"]${functionName}['"]`)
    );
  }
});

test('posSaveBill aborts a pending backend request after 15 seconds', async () => {
  let signal;
  const { record, timers } = loadSupabaseRecord(
    () => { throw new Error('Bill writes must not call Supabase RPC directly.'); },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      signal = options.signal;
      return new Promise(() => {});
    }
  );
  const pending = record.posSaveBill({
    adultCount: 1,
    seniorCount: 0,
    kidsCount: 0,
    compedCount: 0,
    idempotencyKey: 'same-request'
  });
  await new Promise(resolve => setImmediate(resolve));
  const [timeout] = timers.values();

  timeout();

  await assert.rejects(
    pending,
    /Bill save timed out after 15 seconds\..*same form.*idempotency key/
  );
  assert.equal(signal.aborted, true);
  assert.equal(timers.size, 0);
});

test('reservation mapping preserves details and guest counts in both directions', async () => {
  const requests = [];
  const { record } = loadSupabaseRecord(() => {
    throw new Error('Reservation writes must use the Express API.');
  }, {
    auth: {
      async getSession() {
        return { data: { session: { access_token: 'staff-token' } }, error: null };
      }
    }
  }, '', async (url, options) => {
    requests.push({ url, options });
    return {
      ok: true,
      async json() {
        if (options.method === 'DELETE') {
          return { deleted: { id: 'RS-1', deleted: true } };
        }
        return {
          reservation: {
            ...JSON.parse(options.body),
            id: 'RS-1',
            name: 'Juan Dela Cruz',
            email: 'test@example.com',
            phone: '09123456789',
            updated_at: '2026-11-11T00:00:00Z'
          }
        };
      }
    };
  });
  const mapped = record.mapRecord('reservations', {
    id: 'RS-1',
    name: 'Juan Dela Cruz',
    email: 'test@example.com',
    phone: '09123456789',
    reservation_date: '2026-11-11',
    reservation_time: '11:00 AM',
    guests: 7,
    adults: 4,
    senior_pwd_count: 1,
    children: 2,
    source: 'Phone',
    status: 'Pending',
    type: 'Reservation',
    occasion: 'Birthday',
    request: 'Window seat near the garden',
    created_at: '2026-11-11T00:00:00.000Z',
    package_override_reason: 'Approved event exception'
  });

  assert.equal(mapped.name, 'Juan Dela Cruz');
  assert.equal(mapped.email, 'test@example.com');
  assert.equal(mapped.phone, '09123456789');
  assert.equal(mapped.date, '2026-11-11');
  assert.equal(mapped.time, '11:00 AM');
  assert.equal(mapped.adults, 4);
  assert.equal(mapped.seniorPwdCount, 1);
  assert.equal(mapped.children, 2);
  assert.equal(mapped.guests, 7);
  assert.equal(mapped.source, 'Phone');
  assert.equal(mapped.status, 'Pending');
  assert.equal(mapped.type, 'Reservation');
  assert.equal(mapped.occasion, 'Birthday');
  assert.equal(mapped.request, 'Window seat near the garden');
  assert.equal(mapped.createdAt, '2026-11-11T00:00:00.000Z');
  assert.equal(mapped.packageOverrideReason, 'Approved event exception');
  await record.upsert('reservations', {
    id: 'RS-1',
    name: 'Juan Dela Cruz',
    email: 'test@example.com',
    phone: '09123456789',
    date: '2027-01-15',
    time: '11:00 AM',
    guests: 7,
    adults: 4,
    seniorPwdCount: 1,
    children: 2,
    source: 'Phone',
    status: 'Pending',
    type: 'Reservation',
    occasion: 'Birthday',
    request: 'Window seat near the garden',
    packageOverrideReason: 'Approved event exception'
  });
  const payload = JSON.parse(requests[0].options.body);
  assert.equal(requests[0].url, 'http://localhost:3000/api/staff/reservations');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(payload.name, 'Juan Dela Cruz');
  assert.equal(payload.email, 'test@example.com');
  assert.equal(payload.phone, '09123456789');
  assert.equal(payload.reservation_date, '2027-01-15');
  assert.equal(payload.reservation_time, '11:00');
  assert.equal(payload.senior_pwd_count, 1);
  assert.equal(payload.source, 'Phone');
  assert.equal(payload.status, 'Pending');
  assert.equal(payload.type, 'Reservation');
  assert.equal(payload.occasion, 'Birthday');
  assert.equal(payload.request, 'Window seat near the garden');
  assert.equal(payload.package_override_reason, 'Approved event exception');
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'created_at'), false);

  await record.upsert('reservations', {
    id: 'RS-1',
    name: 'Juan Dela Cruz Updated',
    email: 'test@example.com',
    phone: '09123456789',
    date: '2027-01-15',
    time: '11:00 AM',
    guests: 7,
    adults: 4,
    seniorPwdCount: 1,
    children: 2,
    source: 'Phone',
    status: 'Pending',
    type: 'Reservation',
    occasion: 'Birthday',
    request: 'Window seat near the garden',
    packageOverrideReason: 'Approved event exception'
  });
  assert.equal(requests[1].options.method, 'PATCH');
  assert.equal(requests[1].url, 'http://localhost:3000/api/staff/reservations/RS-1');
  assert.equal(JSON.parse(requests[1].options.body).expected_updated_at, '2026-11-11T00:00:00Z');

  await record.remove('reservations', 'RS-1');
  assert.equal(requests[2].options.method, 'DELETE');
  assert.equal(requests[2].url, 'http://localhost:3000/api/staff/reservations/RS-1');
  assert.equal(JSON.parse(requests[2].options.body).expected_updated_at, '2026-11-11T00:00:00Z');
});

test('public reservation submission calls Express with the reservation form payload', async () => {
  let request;
  const { record } = loadSupabaseRecord(() => {
    throw new Error('Public reservation submission must use the Express API.');
  }, {}, '', async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({ reference: 'RSV-1' }) };
  });

  assert.deepEqual(JSON.parse(JSON.stringify(await record.submitPublicReservation({
    name: 'Juan Dela Cruz',
    email: 'test@example.com',
    phone: '09123456789',
    date: '2026-11-25',
    time: '11:00 AM',
    adults: 2,
    seniorPwdCount: 1,
    children: 2,
    guests: 5,
    occasion: 'Birthday',
    request: 'Window seat near the garden',
    packageChargeItemId: 'package-a-id',
    packageUnitPrice: 0,
    turnstileToken: 'test-turnstile-token'
  }))), { reference: 'RSV-1' });
  assert.equal(request.url, 'http://localhost:3000/api/reservations');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(request.options.body), {
    name: 'Juan Dela Cruz',
    email: 'test@example.com',
    phone: '09123456789',
    date: '2026-11-25',
    time: '11:00 AM',
    adults: 2,
    seniorPwdCount: 1,
    children: 2,
    guests: 5,
    occasion: 'Birthday',
    request: 'Window seat near the garden',
    packageChargeItemId: 'package-a-id',
    packageUnitPrice: 0,
    turnstileToken: 'test-turnstile-token'
  });
});

test('table creation, updates, and deletion use the authenticated Express gateway', async () => {
  const requests = [];
  const { record } = loadSupabaseRecord(() => {
    throw new Error('Table writes must use the Express API.');
  }, {
    auth: {
      async getSession() {
        return { data: { session: { access_token: 'staff-token' } }, error: null };
      }
    }
  }, '', async (url, options) => {
    requests.push({ url, options });
    if (options.method === 'DELETE') {
      return { ok: true, json: async () => ({ deleted: { id: 'T-12', deleted: true } }) };
    }
    return {
      ok: true,
      json: async () => ({
        table: {
          ...JSON.parse(options.body),
          id: 'T-12',
          status: 'Available',
          guest: '',
          updated_at: '2026-11-11T00:00:00Z'
        }
      })
    };
  });

  const table = {
    id: 'T-12',
    seats: 4,
    tableType: 'Family',
    area: 'Front',
    status: 'Available',
    x: 10,
    y: 20,
    guest: ''
  };
  await record.upsert('restaurantTables', table);
  await record.upsert('restaurantTables', { ...table, seats: 5 });
  await record.remove('restaurantTables', 'T-12');

  assert.deepEqual(requests.map(({ url, options }) => [url, options.method]), [
    ['http://localhost:3000/api/tables', 'POST'],
    ['http://localhost:3000/api/tables/T-12', 'PATCH'],
    ['http://localhost:3000/api/tables/T-12', 'DELETE']
  ]);
  assert.equal(JSON.parse(requests[1].options.body).expected_updated_at, '2026-11-11T00:00:00Z');
  assert.equal(JSON.parse(requests[2].options.body).expected_updated_at, '2026-11-11T00:00:00Z');
});

test('public reservation submission surfaces Express validation messages', async () => {
  const { record } = loadSupabaseRecord(() => ({}), {}, '', async () => ({
    ok: false,
    json: async () => ({ error: 'A valid phone number is required' })
  }));

  await assert.rejects(
    record.submitPublicReservation({
      name: 'Guest',
      date: '2026-11-25',
      time: '11:00 AM',
      adults: 1
    }),
    { message: 'A valid phone number is required' }
  );
});

test('public reservation package listing uses the restricted catalog RPC and maps prices', async () => {
  let call;
  const { record } = loadSupabaseRecord((name, args) => {
    call = { name, args };
    return Promise.resolve({
      data: [{ id: 'package-a-id', name: 'Package A', unit_price: '0.00' }],
      error: null
    });
  });

  assert.deepEqual(JSON.parse(JSON.stringify(await record.listPublicReservationPackages())), [{
    id: 'package-a-id',
    name: 'Package A',
    unitPrice: 0
  }]);
  assert.equal(call.name, 'public_list_reservation_packages');
  assert.equal(call.args, undefined);
});

test('public reservation submission preserves large categorized guest totals', async () => {
  const calls = [];
  const { record } = loadSupabaseRecord(() => ({}), {}, '', async (url, options) => {
    calls.push({ url, payload: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ reference: `RSV-${calls.length}` }) };
  });
  const examples = [
    { adults: 7, seniorPwdCount: 0, children: 0, guests: 7 },
    { adults: 5, seniorPwdCount: 1, children: 2, guests: 8 },
    { adults: 5, seniorPwdCount: 2, children: 3, guests: 10 },
    { adults: 6, seniorPwdCount: 2, children: 4, guests: 12 }
  ];

  for (const [index, counts] of examples.entries()) {
    await record.submitPublicReservation({
      name: `Large party ${counts.guests}`,
      date: '2026-11-25',
      time: '11:00 AM',
      ...counts
    });
    assert.equal(calls[index].url, 'http://localhost:3000/api/reservations');
    assert.equal(calls[index].payload.guests, counts.guests);
    assert.equal(calls[index].payload.seniorPwdCount, counts.seniorPwdCount);
  }
});

test('reservation reference email invokes the server function with only its lookup fields', async () => {
  let call;
  const { record } = loadSupabaseRecord(
    () => ({}),
    {
      functions: {
        async invoke(name, options) {
          call = { name, options };
          return { data: { sent: true }, error: null };
        }
      }
    }
  );

  assert.equal(await record.sendPublicReservationReference('RSV-1', 'guest@example.com'), true);
  assert.equal(call.name, 'send-reservation-email');
  assert.equal(call.options.body.reference, 'RSV-1');
  assert.equal(call.options.body.email, 'guest@example.com');
  assert.deepEqual(Object.keys(call.options.body).sort(), ['email', 'reference']);
});

test('posSaveBill returns a successful backend response without waiting for its timeout', async () => {
  const expected = { bill: { id: 'bill-1' } };
  const events = [];
  const { record, timers } = loadSupabaseRecord(
    () => { throw new Error('Bill writes must not call Supabase RPC directly.'); },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async () => ({ ok: true, async json() { return expected; } }),
    (...event) => events.push(event)
  );

  assert.equal(await record.posSaveBill({
    billId: null,
    customerName: 'Guest',
    adultCount: 1,
    seniorCount: 0,
    kidsCount: 0,
    compedCount: 0,
    idempotencyKey: 'POSCREATE-1'
  }), expected);
  assert.equal(timers.size, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    ['pos-updated', 'bill-saved', 'bill-1']
  ]);
});

test('recipe mapping preserves the legacy price for older save RPCs', async () => {
  const savedRow = {
    id: 'REC-1',
    name: 'Test Stew',
    category: 'Main Course',
    menu_price: 12,
    wastage: 5,
    batch_yield: 4,
    prep_target: 12,
    prep_notes: '',
    is_active: false,
    updated_at: '2026-11-18T00:00:00Z',
    ingredients: [{ ingredient_id: 'ING-1', quantity: 2 }]
  };
  let rpcCall;
  const { record, timers } = loadSupabaseRecord((name, args) => {
    rpcCall = { name, args };
    return {
      abortSignal() {
        return Promise.resolve({ data: savedRow, error: null });
      }
    };
  });

  const saved = await record.upsert('recipes', {
    id: 'REC-1',
    name: 'Test Stew',
    category: 'Main Course',
    menuPrice: 12,
    wastage: 5,
    batchYield: 4,
    prepTarget: 12,
    prepNotes: '',
    isActive: false,
    ingredients: [{ ingredientId: 'ING-1', quantity: 2 }]
  });

  assert.equal(rpcCall.name, 'save_recipe');
  assert.equal(rpcCall.args.payload.menu_price, 12);
  assert.equal(rpcCall.args.payload.is_active, false);
  assert.equal(JSON.stringify(rpcCall.args.payload.ingredients), JSON.stringify([{ ingredient_id: 'ING-1', quantity: 2 }]));
  assert.equal(saved.isActive, false);
  assert.equal(saved.menuPrice, 12);
  assert.equal(Object.hasOwn(saved, 'price'), false);
  assert.equal(JSON.stringify(saved.ingredients), JSON.stringify([{ ingredientId: 'ING-1', quantity: 2 }]));
  assert.equal(timers.size, 0);
});

test('recipe insert defaults the hidden legacy price to zero', async () => {
  let payload;
  const { record } = loadSupabaseRecord((name, args) => {
    assert.equal(name, 'save_recipe');
    payload = args.payload;
    return {
      abortSignal() {
        return Promise.resolve({ data: { id: 'REC-2' }, error: null });
      }
    };
  });

  await record.upsert('recipes', {
    id: 'REC-2',
    name: 'New Stew',
    category: 'Main Course',
    wastage: 5,
    batchYield: 4,
    prepTarget: 12,
    prepNotes: '',
    isActive: true,
    ingredients: [{ ingredientId: 'ING-1', quantity: 2 }]
  });

  assert.equal(payload.menu_price, 0);
});

test('product lifecycle uses the authenticated inventory API and product mapping retains inactive state', async () => {
  let request;
  const inspection = {
    product_id: 'ING-7',
    is_active: false,
    is_used: true,
    usage: { physical_counts: 2 },
    active_recipes: []
  };
  const { record, timers } = loadSupabaseRecord(() => {
    throw new Error('Product lifecycle must not call Supabase directly.');
  }, {
    auth: {
      async getSession() {
        return { data: { session: { access_token: 'staff-token' } }, error: null };
      }
    }
  }, '', async (url, options) => {
    request = { url, options };
    return {
      ok: true,
      async json() {
        return { result: inspection };
      }
    };
  });

  const product = record.mapRecord('ingredients', {
    id: 'ING-7',
    name: 'Archived product',
    category: 'Dry Goods',
    unit: 'kg',
    cost: '5.25',
    stock: '0',
    minimum: '1',
    is_active: false,
    updated_at: '2026-11-18T00:00:00Z'
  });
  assert.equal(product.isActive, false);

  assert.deepEqual(JSON.parse(JSON.stringify(await record.productLifecycle('inspect', 'ING-7'))), inspection);
  assert.equal(request.url, 'http://localhost:3000/api/inventory/products/ING-7/lifecycle');
  assert.equal(request.options.headers.Authorization, 'Bearer staff-token');
  assert.deepEqual(JSON.parse(request.options.body), { action: 'inspect', reason: '' });
  assert.equal(timers.size, 0);
});

test('active product categories are exported, ordered, and filtered', async () => {
  const query = {};
  const queryBuilder = {
    select(columns) {
      query.columns = columns;
      return this;
    },
    eq(column, value) {
      query.filter = { column, value };
      return this;
    },
    order(column) {
      query.order = column;
      return this;
    },
    then(resolve, reject) {
      return Promise.resolve({
        data: [{ name: 'Dry Goods' }, { name: 'Produce' }],
        error: null
      }).then(resolve, reject);
    }
  };
  const { record } = loadSupabaseRecord(() => ({}), {
    from(table) {
      query.table = table;
      return queryBuilder;
    }
  });

  assert.deepEqual(Array.from(await record.loadProductCategories()), ['Dry Goods', 'Produce']);
  assert.equal(query.table, 'product_categories');
  assert.equal(query.columns, 'name');
  assert.deepEqual(JSON.parse(JSON.stringify(query.filter)), { column: 'is_active', value: true });
  assert.equal(query.order, 'name');
});

test('production log mapping retains its immutable cost snapshot', () => {
  const { record } = loadSupabaseRecord(() => ({}));
  const mapped = record.mapRecord('productionLogs', {
    id: 'PROD-1',
    recipe_id: 'REC-1',
    quantity: 1,
    covers_produced: 18,
    batch_cost_snapshot: '328.5000',
    cost_snapshot_at: '2026-11-18T02:30:00Z',
    production_date: '2026-11-18',
    mode: 'Buffet batch #1'
  });

  assert.equal(mapped.batchCostSnapshot, 328.5);
  assert.equal(mapped.costSnapshotAt, '2026-11-18T02:30:00Z');
});

test('posCloseBill sends bill payment details to the backend and clears its timeout', async () => {
  let call;
  const events = [];
  const expected = { bill: { id: 'bill-1', status: 'Closed' } };
  const { record, timers } = loadSupabaseRecord(
    () => { throw new Error('Payment writes must not call Supabase RPC directly.'); },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      call = { url, options };
      return { ok: true, async json() { return expected; } };
    },
    (...event) => events.push(event)
  );

  assert.equal(await record.posCloseBill('bill-1', 1496, 'same-payment-key'), expected);
  assert.equal(call.url, 'http://localhost:3000/api/pos/bills/bill-1/close');
  assert.deepEqual(JSON.parse(call.options.body), {
    tenderedAmount: 1496,
    idempotencyKey: 'same-payment-key'
  });
  assert.equal(call.options.headers.Authorization, 'Bearer staff-token');
  assert.equal(timers.size, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(events)), [
    ['pos-updated', 'bill-closed', 'bill-1']
  ]);
});

test('posCloseBill aborts and reports when the backend does not respond within 15 seconds', async () => {
  let signal;
  const { record, timers } = loadSupabaseRecord(
    () => { throw new Error('Payment writes must not call Supabase RPC directly.'); },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      signal = options.signal;
      return new Promise(() => {});
    }
  );
  const pending = record.posCloseBill('bill-1', 1496, 'retry-same-payment');
  await new Promise(resolve => setImmediate(resolve));
  const [timeout] = timers.values();

  timeout();

  await assert.rejects(
    pending,
    /Bill close timed out after 15 seconds\..*same payment form.*idempotency key/
  );
  assert.equal(signal.aborted, true);
  assert.equal(timers.size, 0);
});

test('posListUnresolvedStaleBookings calls the role-guarded listing RPC', async () => {
  let call;
  const expected = [{ reservation_id: 'reservation-1', resolution_label: 'Payable' }];
  const { record, timers } = loadSupabaseRecord(name => {
    call = { name };
    return {
      abortSignal() {
        return Promise.resolve({ data: expected, error: null });
      }
    };
  });

  assert.deepEqual(JSON.parse(JSON.stringify(await record.posListUnresolvedStaleBookings())), expected);
  assert.equal(call.name, 'pos_list_unresolved_stale_bookings');
  assert.equal(timers.size, 0);
});

test('posListUnresolvedStaleBookings normalizes legacy reservation ID aliases', async () => {
  const { record } = loadSupabaseRecord(() => ({
    abortSignal() {
      return Promise.resolve({
        data: [{ id: 'reservation-1', resolution_label: 'Unresolved' }],
        error: null
      });
    }
  }));

  assert.deepEqual(JSON.parse(JSON.stringify(await record.posListUnresolvedStaleBookings())), [{
    id: 'reservation-1',
    reservation_id: 'reservation-1',
    resolution_label: 'Unresolved'
  }]);
});

test('posListUnresolvedStaleBookings rejects rows without a reservation ID', async () => {
  const { record, timers } = loadSupabaseRecord(() => ({
    abortSignal() {
      return Promise.resolve({
        data: [{ name: 'Guest without ID' }],
        error: null
      });
    }
  }));

  await assert.rejects(
    record.posListUnresolvedStaleBookings(),
    /Unresolved booking row 1 is missing a reservation ID/
  );
  assert.equal(timers.size, 0);
});

test('posResolveStaleBooking sends explicit outcome, confirmation, deposit, and idempotency arguments', async () => {
  let request;
  const expected = { reservation_id: 'reservation-1', status: 'Completed' };
  const { record, timers } = loadSupabaseRecord(() => {
    throw new Error('Stale booking resolution must use the Express API.');
  }, {
    auth: {
      async getSession() {
        return { data: { session: { access_token: 'staff-token' } }, error: null };
      }
    }
  }, '', async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({ result: expected }) };
  });

  assert.equal(await record.posResolveStaleBooking({
    reservationId: 'reservation-1',
    outcome: 'close_without_charge',
    reason: 'Verified test record; no meal was served.',
    confirmNoMeal: true,
    depositAction: 'refund',
    depositReason: 'Return the held customer deposit.',
    idempotencyKey: 'same-resolution-key'
  }), expected);
  assert.equal(request.url, 'http://localhost:3000/api/staff/reservations/reservation-1/resolve-stale-booking');
  assert.equal(request.options.method, 'POST');
  assert.deepEqual(JSON.parse(request.options.body), {
    outcome: 'close_without_charge',
    reason: 'Verified test record; no meal was served.',
    confirm_no_meal: true,
    deposit_action: 'refund',
    deposit_reason: 'Return the held customer deposit.',
    idempotency_key: 'same-resolution-key'
  });
  assert.equal(timers.size, 0);
});

test('posResolveStaleBooking rejects a missing reservation ID before calling the RPC', async () => {
  let called = false;
  const { record, timers } = loadSupabaseRecord(() => {
    called = true;
    return {};
  });

  await assert.rejects(record.posResolveStaleBooking({
    outcome: 'no_show',
    reason: 'Confirmed no-show after checking the booking.',
    idempotencyKey: 'same-resolution-key'
  }), /A reservation ID is required/);
  assert.equal(called, false);
  assert.equal(timers.size, 0);
});

test('posRevenueReport sends date, grouping, and pagination arguments through the guarded RPC', async () => {
  let call;
  const expected = { today_revenue: 1250, closed_bill_count: 3 };
  const { record, timers } = loadSupabaseRecord((name, args) => {
    call = { name, args };
    return {
      abortSignal() {
        return Promise.resolve({ data: expected, error: null });
      }
    };
  });

  assert.deepEqual(await record.posRevenueReport(
    'closed_bill_summary', '2026-11-01', '2026-11-17', 'day', true, 2, 50
  ), expected);
  assert.equal(call.name, 'pos_revenue_report');
  assert.deepEqual(JSON.parse(JSON.stringify(call.args)), {
    p_report_key: 'closed_bill_summary',
    p_start_date: '2026-11-01',
    p_end_date: '2026-11-17',
    p_group_by: 'day',
    p_include_waste: true,
    p_page: 2,
    p_page_size: 50
  });
  assert.equal(timers.size, 0);
});

test('posRevenueReport aborts and reports a 15-second timeout', async () => {
  let signal;
  const { record, timers } = loadSupabaseRecord(() => ({
    abortSignal(requestSignal) {
      signal = requestSignal;
      return new Promise(() => {});
    }
  }));
  const pending = record.posRevenueReport('dashboard');
  const [timeout] = timers.values();

  timeout();

  await assert.rejects(pending, /POS revenue report timed out after 15 seconds/);
  assert.equal(signal.aborted, true);
  assert.equal(timers.size, 0);
});

test('posResolveStaleBooking aborts after 15 seconds and retains retry guidance', async () => {
  let signal;
  const { record, timers } = loadSupabaseRecord(() => {
    throw new Error('Stale booking resolution must use the Express API.');
  }, {
    auth: {
      async getSession() {
        return { data: { session: { access_token: 'staff-token' } }, error: null };
      }
    }
  }, '', async (url, options) => {
    signal = options.signal;
    return new Promise(() => {});
  });
  const pending = record.posResolveStaleBooking({
    reservationId: 'reservation-1',
    outcome: 'close_without_charge',
    reason: 'Verified test record; no meal was served.',
    confirmNoMeal: true,
    idempotencyKey: 'retry-same-resolution'
  });
  await new Promise(resolve => setImmediate(resolve));
  const [timeout] = timers.values();

  timeout();

  await assert.rejects(
    pending,
    /Stale booking resolution timed out after 15 seconds\..*same dialog.*idempotency key/
  );
  assert.equal(signal.aborted, true);
  assert.equal(timers.size, 0);
});

test('posListUnresolvedStaleBookings reports a timeout and aborts the request', async () => {
  let signal;
  const { record, timers } = loadSupabaseRecord(() => ({
    abortSignal(requestSignal) {
      signal = requestSignal;
      return new Promise(() => {});
    }
  }));
  const pending = record.posListUnresolvedStaleBookings();
  const [timeout] = timers.values();

  timeout();

  await assert.rejects(pending, /Unresolved bookings request timed out after 15 seconds/);
  assert.equal(signal.aborted, true);
  assert.equal(timers.size, 0);
});

test('posSeatAndOpenWalkIn sends all counts and the stable idempotency key', async () => {
  let call;
  const expected = { reservation: { id: 'walk-in-1' }, bill: { id: 'bill-1' }, lines: [] };
  const { record, timers } = loadSupabaseRecord(
    () => { throw new Error('Walk-in writes must not call Supabase RPC directly.'); },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      call = { url, options };
      return { ok: true, async json() { return expected; } };
    }
  );

  assert.equal(await record.posSeatAndOpenWalkIn({
    customerName: 'Walk-in guest',
    phone: '',
    email: '',
    date: '2026-11-11',
    time: '12:00 PM',
    tableId: 'T05',
    adultCount: 4,
    seniorCount: 1,
    kidsCount: 2,
    notes: '',
    idempotencyKey: 'same-walk-in-request'
  }), expected);
  assert.equal(call.url, 'http://localhost:3000/api/pos/walk-ins');
  assert.equal(call.options.headers.Authorization, 'Bearer staff-token');
  assert.deepEqual(JSON.parse(call.options.body), {
    customerName: 'Walk-in guest',
    phone: '',
    email: '',
    date: '2026-11-11',
    time: '12:00',
    tableId: 'T05',
    adultCount: 4,
    seniorCount: 1,
    kidsCount: 2,
    notes: '',
    idempotencyKey: 'same-walk-in-request'
  });
  assert.equal(timers.size, 0);
});

test('posSeatAndOpenWalkIn aborts after the 15-second timeout', async () => {
  let signal;
  const { record, timers } = loadSupabaseRecord(
    () => { throw new Error('Walk-in writes must not call Supabase RPC directly.'); },
    {
      auth: {
        async getSession() {
          return { data: { session: { access_token: 'staff-token' } }, error: null };
        }
      }
    },
    '',
    async (url, options) => {
      signal = options.signal;
      return new Promise(() => {});
    }
  );
  const pending = record.posSeatAndOpenWalkIn({
    idempotencyKey: 'retry-same-request'
  });
  await new Promise(resolve => setImmediate(resolve));
  const [timeout] = timers.values();

  timeout();

  await assert.rejects(pending, /Walk-in seat-and-bill request timed out after 15 seconds\..*same form.*idempotency key/);
  assert.equal(signal.aborted, true);
  assert.equal(timers.size, 0);
});

test('POS and business-event setting updates call the authenticated Express API', async () => {
  let call;
  const { record } = loadSupabaseRecord(() => ({}), {
    auth: {
      async getSession() {
        return { data: { session: { access_token: 'staff-token' } }, error: null };
      }
    }
  }, '', async (url, options) => {
    call = { url, options };
    return {
      ok: true,
      async json() {
        return {
          setting: {
            id: 'large-sale-setting',
            setting_key: 'business_event_large_sale_threshold',
            setting_value: '25000.50',
            setting_type: 'number',
            description: 'Large sale threshold',
            is_system: true,
            updated_at: '2026-03-10T12:00:00Z'
          }
        };
      }
    };
  });

  const saved = await record.upsert('posSettings', {
    id: 'large-sale-setting',
    key: 'business_event_large_sale_threshold',
    value: '25000.50',
    type: 'number',
    description: 'Large sale threshold',
    isSystem: true
  });

  assert.equal(call.url, 'http://localhost:3000/api/admin/pos-settings/business_event_large_sale_threshold');
  assert.equal(call.options.method, 'PATCH');
  assert.equal(call.options.headers.Authorization, 'Bearer staff-token');
  assert.deepEqual(JSON.parse(call.options.body), { value: '25000.50' });
  assert.equal(saved.key, 'business_event_large_sale_threshold');
  assert.equal(saved.value, '25000.50');
});

test('inviteUser calls the Express API with normalized invitation fields', async () => {
  let invocation;
  const { record, inviteRoles } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke(name, options) {
        invocation = { name, options };
        return { data: { invitation_id: 'invite-1', status: 'Pending' }, error: null };
      }
    }
  });

  const result = await record.inviteUser({
    email: '  Staff@Example.com ',
    fullName: '  Sam Staff  ',
    role: 'Receptionist'
  });

  assert.equal(invocation.name, 'invite-user');
  assert.equal(invocation.options.body.action, 'invite');
  assert.equal(invocation.options.body.email, 'staff@example.com');
  assert.equal(invocation.options.body.full_name, 'Sam Staff');
  assert.equal(invocation.options.body.role, 'Receptionist');
  assert.equal(result.invitation_id, 'invite-1');
  assert.deepEqual(Array.from(inviteRoles), ['Manager', 'Receptionist', 'Inventory Clerk', 'Chef / Kitchen Staff']);
});

test('createFaceLoginChallenge accepts a valid one-time server challenge', async () => {
  let invocation;
  const { record, timers } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke(name, options) {
        invocation = { name, options };
        return {
          data: {
            challenge_id: '8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c',
            actions: ['left', 'right'],
            expires_at: '2027-01-15T12:02:00Z'
          },
          error: null
        };
      }
    }
  });

  const result = await record.createFaceLoginChallenge();

  assert.equal(invocation.name, 'face-login');
  assert.deepEqual(JSON.parse(JSON.stringify(invocation.options.body)), { action: 'challenge' });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    challengeId: '8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c',
    actions: ['left', 'right'],
    expiresAt: '2027-01-15T12:02:00Z'
  });
  assert.equal(timers.size, 0);
});

test('createFaceLoginChallenge rejects malformed challenge responses', async () => {
  const { record } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke() {
        return {
          data: {
            challenge_id: 'invalid',
            actions: ['left', 'left'],
            expires_at: 'not-a-date'
          },
          error: null
        };
      }
    }
  });

  await assert.rejects(record.createFaceLoginChallenge(), /invalid challenge/);
});

test('faceLogin submits descriptor and server-validated challenge evidence', async () => {
  let invocation;
  const descriptor = Array.from({ length: 128 }, (_, index) => index / 128);
  const challengeId = '8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c';
  const challengeResponse = {
    baseline: { yaw: 0, face_ratio: 0.2 },
    steps: [
      { action: 'left', yaw: 0.14 },
      { action: 'right', yaw: -0.14 }
    ]
  };
  const { record, timers } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke(name, options) {
        invocation = { name, options };
        return { data: { token_hash: 'a'.repeat(64) }, error: null };
      }
    }
  });

  const result = await record.faceLogin(descriptor, challengeId, challengeResponse);

  assert.equal(invocation.name, 'face-login');
  assert.equal(invocation.options.body.action, 'verify');
  assert.equal(invocation.options.body.challenge_id, challengeId);
  assert.deepEqual(Array.from(invocation.options.body.descriptor), descriptor);
  assert.deepEqual(JSON.parse(JSON.stringify(invocation.options.body.challenge_response)), challengeResponse);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { tokenHash: 'a'.repeat(64) });
  assert.equal(timers.size, 0);
  await assert.rejects(
    record.faceLogin([0.1], challengeId, challengeResponse),
    /valid face scan/
  );
  await assert.rejects(
    record.faceLogin(descriptor),
    /server-issued face challenge/
  );
});

test('checkFaceRegistration checks the scanned descriptor through the protected backend', async () => {
  let invocation;
  const descriptor = Array.from({ length: 128 }, (_, index) => index / 128);
  const { record } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke(name, options) {
        invocation = { name, options };
        return { data: { registered: false }, error: null };
      }
    }
  });

  const result = await record.checkFaceRegistration(descriptor);

  assert.equal(invocation.name, 'invite-user');
  assert.equal(invocation.options.body.action, 'check_face');
  assert.deepEqual(Array.from(invocation.options.body.descriptor), descriptor);
  assert.equal(result.registered, false);

  const duplicateRecord = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke() {
        return {
          data: null,
          error: {
            message: 'Edge Function returned a non-2xx status code',
            context: new Response(JSON.stringify({
              message: 'This face is already registered and cannot be registered again.',
              code: 'duplicate_face'
            }), { status: 409, headers: { 'Content-Type': 'application/json' } })
          }
        };
      }
    }
  }).record;
  await assert.rejects(
    duplicateRecord.checkFaceRegistration(descriptor),
    /This face is already registered and cannot be registered again\./
  );
});

test('faceLogin distinguishes an unrecognized face from an unreachable function', async () => {
  const descriptor = Array(128).fill(0);
  const challengeId = '8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c';
  const challengeResponse = {
    baseline: { yaw: 0, face_ratio: 0.2 },
    steps: [
      { action: 'left', yaw: 0.14 },
      { action: 'right', yaw: -0.14 }
    ]
  };
  const noMatchRecord = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke() {
        return {
          data: null,
          error: {
            name: 'FunctionsHttpError',
            message: 'Edge Function returned a non-2xx status code',
            context: new Response(JSON.stringify({
              message: 'Face does not match the registered user.',
              code: 'face_not_recognized'
            }), { status: 401, headers: { 'Content-Type': 'application/json' } })
          }
        };
      }
    }
  }).record;
  await assert.rejects(
    noMatchRecord.faceLogin(descriptor, challengeId, challengeResponse),
    /Face does not match the registered user/
  );

  const partialMatchRecord = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke() {
        return {
          data: null,
          error: {
            name: 'FunctionsHttpError',
            message: 'Edge Function returned a non-2xx status code',
            context: new Response(JSON.stringify({
              message: 'Face partially matches. Please retake the scan.',
              code: 'face_partial_match'
            }), { status: 401, headers: { 'Content-Type': 'application/json' } })
          }
        };
      }
    }
  }).record;
  await assert.rejects(
    partialMatchRecord.faceLogin(descriptor, challengeId, challengeResponse),
    /Face partially matches\. Please retake the scan\./
  );

  const unreachableRecord = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke() {
        return {
          data: null,
          error: {
            name: 'FunctionsFetchError',
            message: 'Failed to send a request to the Edge Function',
            context: new Error('Failed to fetch')
          }
        };
      }
    }
  }).record;
  await assert.rejects(
    unreachableRecord.faceLogin(descriptor, challengeId, challengeResponse),
    /confirm the face-login Edge Function is deployed with JWT verification disabled/
  );
});

test('inviteUser forwards an optional verification record and requires its returned ID', async () => {
  let invocation;
  const verificationRecord = {
    applicant_name: 'Sam Staff',
    id_type: 'National ID',
    id_number_masked: '****5678',
    ocr_summary: { full_name: 'Sam Staff', dob: '1990-01-02', address: 'Test', ocr_passed: true },
    face_match_score: 97,
    face_match_result: 'match',
    override_used: false,
    override_reason: null,
    id_image_path: 'admin/folder/id.jpg',
    selfie_path: 'admin/folder/selfie.jpg',
    consent_given: true
  };
  const { record } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke(name, options) {
        invocation = { name, options };
        return {
          data: { invitation_id: 'invite-1', verification_record_id: 'record-1', status: 'Pending' },
          error: null
        };
      }
    }
  });

  const result = await record.inviteUser({
    email: 'staff@example.com',
    fullName: 'Sam Staff',
    role: 'Manager',
    verificationRecord
  });

  assert.equal(invocation.name, 'invite-user');
  assert.deepEqual(JSON.parse(JSON.stringify(invocation.options.body.verification_record)), verificationRecord);
  assert.equal(result.verification_record_id, 'record-1');
});

test('verification record loading is searchable and selects only masked ID data', async () => {
  const query = {};
  const row = {
    id: 'record-1',
    applicant_name: 'Sam Staff',
    id_type: 'National ID',
    id_number_masked: '****5678',
    ocr_summary: { full_name: 'Sam Staff', dob: '', address: '', ocr_passed: true },
    face_scan_passed: null,
    face_match_score: 84,
    face_match_result: 'manual_review',
    override_used: false,
    override_reason: null,
    verified_by: 'admin-1',
    verified_at: '2026-01-01T00:00:00Z',
    role_assigned: 'Manager',
    assigned_by: 'admin-1',
    assigned_at: '2026-01-01T00:00:00Z',
    invitation_id: 'invite-1',
    profile_id: 'profile-1',
    id_image_path: 'admin/folder/id.jpg',
    selfie_path: 'admin/folder/selfie.jpg',
    consent_given: false,
    consent_at: null,
    final_status: 'Approved',
    created_at: '2026-01-01T00:00:00Z',
    retention_until: '2026-04-01T00:00:00Z',
    supersedes_id: null
  };
  const queryBuilder = {
    select(columns) {
      query.columns = columns;
      return this;
    },
    order(column, options) {
      query.order = { column, options };
      return this;
    },
    limit(limit) {
      query.limit = limit;
      return this;
    },
    ilike(column, value) {
      query.filter = { column, value };
      return this;
    },
    abortSignal() {
      return this;
    },
    then(resolve, reject) {
      return Promise.resolve({ data: [row], error: null }).then(resolve, reject);
    }
  };
  const { record } = loadSupabaseRecord(() => ({}), {
    from(table) {
      query.table = table;
      return queryBuilder;
    }
  });

  const records = await record.loadVerificationRecords('Sam');

  assert.equal(query.table, 'verification_records');
  assert.equal(query.filter.column, 'applicant_name');
  assert.equal(query.filter.value, '%Sam%');
  assert.equal(query.order.column, 'verified_at');
  assert.equal(query.limit, 1000);
  assert.equal(query.columns.split(',').includes('id_number'), false);
  assert.equal(query.columns.split(',').includes('face_scan_passed'), true);
  assert.equal(records[0].id_number_masked, '****5678');
  assert.equal(records[0].face_match_result, 'manual_review');
});

test('verification evidence uses the authenticated backend and removes only actor-owned paths', async () => {
  const uploads = [];
  let removedPaths;
  const actorId = '9a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c';
  const { record } = loadSupabaseRecord(() => ({}), {
    auth: {
      async getUser() {
        return { data: { user: { id: actorId } }, error: null };
      }
    },
    storage: {
      from(bucket) {
        assert.equal(bucket, 'verification-evidence');
        return {
          async upload(path, file, options) {
            uploads.push({ path, file, options });
            return { data: { path }, error: null };
          },
          async remove(paths) {
            removedPaths = paths;
            return { data: paths.map(path => ({ name: path })), error: null };
          }
        };
      }
    }
  });

  const paths = await record.uploadVerificationEvidence({
    idImage: { size: 12, type: 'image/png' },
    selfie: { size: 10, type: 'image/jpeg' }
  });
  await record.removeVerificationEvidence([paths.id_image_path, paths.selfie_path]);

  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].path, `${actorId}/8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c/id.png`);
  assert.equal(uploads[1].path, `${actorId}/8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c/selfie.jpg`);
  assert.equal(uploads[0].options.upsert, false);
  assert.deepEqual(removedPaths, [paths.id_image_path, paths.selfie_path]);
  await assert.rejects(
    record.removeVerificationEvidence(['another-admin/folder/id.jpg']),
    /Only this Administrator/
  );
});

test('user-management API requests abort after 15 seconds', async () => {
  let signal;
  const { record, timers } = loadSupabaseRecord(() => ({}), {
    functions: {
      invoke(name, options) {
        signal = options.signal;
        return new Promise(() => {});
      }
    }
  });

  const pending = record.inviteUser({
    email: 'staff@example.com',
    fullName: 'Staff User',
    role: 'Manager'
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.size, 1);
  [...timers.values()][0]();
  await assert.rejects(pending, /Invitation request timed out after 15 seconds/);
  assert.equal(signal.aborted, true);
  assert.equal(timers.size, 0);
});

test('inviteUser rejects Administrator and surfaces Edge Function error messages', async () => {
  let invoked = false;
  const { record } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke() {
        invoked = true;
        return {
          data: null,
          error: {
            message: 'Edge Function returned a non-2xx status code',
            context: { clone: () => ({ json: async () => ({ error: 'A pending invitation already exists.' }) }) }
          }
        };
      }
    }
  });

  await assert.rejects(
    record.inviteUser({ email: 'admin@example.com', fullName: 'Admin User', role: 'Administrator' }),
    /valid staff role/
  );
  assert.equal(invoked, false);
  await assert.rejects(
    record.inviteUser({ email: 'staff@example.com', fullName: 'Staff User', role: 'Manager' }),
    /A pending invitation already exists/
  );
});

test('resendUserInvitation invokes the Edge Function and retains structured error codes', async () => {
  let invocation;
  const { record } = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke(name, options) {
        invocation = { name, options };
        return {
          data: {
            invitation_id: 'invite-1',
            status: 'Pending',
            expires_at: '2026-11-25T12:00:00Z'
          },
          error: null
        };
      }
    }
  });

  const result = await record.resendUserInvitation('invite-1');
  assert.equal(invocation.name, 'invite-user');
  assert.deepEqual(JSON.parse(JSON.stringify(invocation.options.body)), {
    action: 'resend',
    invitation_id: 'invite-1'
  });
  assert.equal(result.status, 'Pending');

  const failed = loadSupabaseRecord(() => ({}), {
    functions: {
      async invoke() {
        return {
          data: null,
          error: {
            message: 'Edge Function returned a non-2xx status code',
            context: {
              clone: () => ({
                json: async () => ({
                  error: 'Supabase Auth email rate limit reached. Try again later.',
                  message: 'Supabase Auth email rate limit reached. Try again later.',
                  code: 'rate_limited'
                })
              })
            }
          }
        };
      }
    }
  });
  await assert.rejects(
    failed.record.resendUserInvitation('invite-1'),
    error => error.message.includes('rate limit') && error.code === 'rate_limited'
  );
});

test('loadUserInvites reads required history fields and expiry newest-first', async () => {
  const invitation = {
    id: 'invite-1',
    email: 'staff@example.com',
    full_name: 'Staff User',
    role: 'Manager',
    status: 'Accepted',
    invited_at: '2026-11-18T12:00:00Z',
    accepted_at: '2026-11-18T13:00:00Z',
    expires_at: '2026-11-25T12:00:00Z',
    invited_by: 'admin-1'
  };
  let query;
  const { record } = loadSupabaseRecord(() => ({}), {
    from(table) {
      query = { table };
      return {
        select(columns) {
          query.columns = columns;
          return this;
        },
        order(column, options) {
          query.order = { column, options };
          return Promise.resolve({ data: [invitation], error: null });
        }
      };
    }
  });

  assert.deepEqual(await record.loadUserInvites(), [invitation]);
  assert.equal(query.table, 'user_invites');
  assert.equal(query.columns, 'id,email,full_name,role,status,invited_at,accepted_at,expires_at,invited_by');
  assert.equal(query.order.column, 'invited_at');
  assert.equal(query.order.options.ascending, false);
});

test('notification state adapters use the Express gateway and validate responses', async () => {
  const calls = [];
  const { record, timers } = loadSupabaseRecord((name, args) => {
    calls.push({ name, args });
    return {
      abortSignal() {
        return Promise.resolve({
          data: name === 'costtrack_api_notification_read_keys' ? ['stock:flour'] : 2,
          error: null
        });
      }
    };
  });

  assert.deepEqual(await record.notificationReadKeys(), ['stock:flour']);
  assert.equal(await record.markNotificationsRead(['stock:flour', 'reservation:r1']), 2);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    {
      name: 'costtrack_api_notification_read_keys',
      args: { actor_user_id: '9a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c' }
    },
    {
      name: 'costtrack_api_mark_notifications_read',
      args: {
        actor_user_id: '9a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c',
        notification_keys: ['stock:flour', 'reservation:r1']
      }
    }
  ]);
  assert.equal(timers.size, 0);
  await assert.rejects(record.markNotificationsRead([1]), /array of strings/);
});

test('notification and expiry batch records map the fields used by the bell', () => {
  const { record } = loadSupabaseRecord(() => ({}));
  const notification = record.mapRecord('notifications', {
    id: 'NOTICE-1',
    type: 'low_stock',
    severity: 'warning',
    message: 'Flour is low',
    target_roles: ['Administrator', 'Inventory Clerk'],
    reference_type: 'ingredient',
    reference_id: 'ING-1',
    is_resolved: false,
    dedupe_key: 'stock:ING-1',
    created_at: '2026-11-18T02:30:00Z'
  });
  const batch = record.mapRecord('inventoryBatches', {
    id: 'BATCH-1',
    product_id: 'ING-1',
    quantity_remaining: '3',
    expiration_date: '2026-11-20',
    received_date: '2026-11-10',
    status: 'Active',
    created_at: '2026-11-10T02:30:00Z'
  });

  assert.equal(notification.dedupeKey, 'stock:ING-1');
  assert.deepEqual(notification.targetRoles, ['Administrator', 'Inventory Clerk']);
  assert.equal(notification.createdAt, '2026-11-18T02:30:00Z');
  assert.equal(batch.quantityRemaining, 3);
  assert.equal(batch.expirationDate, '2026-11-20');
});
