const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { createApp } = require('../../server/app');

const ADMIN_ID = '8a7fbe8e-ec7e-41f2-9fb5-b7d77fca347c';
const TARGET_ID = 'f793b460-c76e-42cb-97d7-a76a33f50f9b';
const FOLDER_ID = 'd40f0e2b-06e5-4db4-b42b-9b3b1a67d9b2';

function createTestApp({
  role = 'Administrator',
  rpcResults = {},
  edgeResult = { data: { invitation_id: TARGET_ID, status: 'Pending' }, error: null },
  storageResult = { data: {}, error: null }
} = {}) {
  const rpcCalls = [];
  const edgeCalls = [];
  const storageCalls = [];
  const serviceClient = {
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      return typeof rpcResults[name] === 'function'
        ? rpcResults[name](args)
        : rpcResults[name] || { data: 0, error: null };
    },
    functions: {
      async invoke(name, options) {
        edgeCalls.push({ name, options });
        return typeof edgeResult === 'function'
          ? edgeResult(options.body)
          : edgeResult;
      }
    },
    storage: {
      from(bucket) {
        return {
          async upload(path, body, options) {
            storageCalls.push({ action: 'upload', bucket, path, body, options });
            return storageResult;
          },
          async remove(paths) {
            storageCalls.push({ action: 'remove', bucket, paths });
            return storageResult;
          }
        };
      }
    }
  };
  const app = createApp({
    reservationClientFactory: () => ({ async rpc() { return { data: null, error: null }; } }),
    inventoryStaffAuthenticator: async token => token === 'staff-token'
      ? { userId: ADMIN_ID, role, client: {} }
      : null,
    serviceRoleClient: serviceClient
  });
  return { app, edgeCalls, rpcCalls, storageCalls };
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
  token = 'staff-token',
  headers = {}
} = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body instanceof Buffer ? {} : { 'content-type': 'application/json' }),
      ...headers
    },
    body: body instanceof Buffer ? body : JSON.stringify(body)
  });
}

test('notification and administrative mutations require authenticated authorized roles', async () => {
  const { app, edgeCalls, rpcCalls } = createTestApp({ role: 'Manager' });
  await withServer(app, async baseUrl => {
    const adminResponse = await request(baseUrl, '/api/admin/user-management', {
      body: { action: 'remove_user', user_id: TARGET_ID }
    });
    assert.equal(adminResponse.status, 403);
    assert.equal((await adminResponse.json()).code, 'FORBIDDEN');

    const resolveResponse = await request(baseUrl, '/api/notifications/resolve', {
      body: { notification_keys: ['system:5ac1c52c-0f47-4a77-890e-5f5e9786c3fd'] }
    });
    assert.equal(resolveResponse.status, 200);
  });
  assert.equal(edgeCalls.length, 0);
  assert.equal(rpcCalls.length, 1);

  const { app: unauthenticated, edgeCalls: unauthenticatedCalls } = createTestApp();
  await withServer(unauthenticated, async baseUrl => {
    const response = await request(baseUrl, '/api/admin/user-management', {
      body: { action: 'remove_user', user_id: TARGET_ID },
      token: null
    });
    assert.equal(response.status, 401);
  });
  assert.equal(unauthenticatedCalls.length, 0);
});

test('administrative user actions are validated and proxied only with the actor token', async () => {
  const { app, edgeCalls } = createTestApp();
  await withServer(app, async baseUrl => {
    const invalid = await request(baseUrl, '/api/admin/user-management', {
      body: { action: 'invite', email: 'bad email', full_name: '', role: 'Administrator' }
    });
    assert.equal(invalid.status, 422);
    assert.equal((await invalid.json()).code, 'VALIDATION_ERROR');
    assert.equal(edgeCalls.length, 0);

    const response = await request(baseUrl, '/api/admin/user-management', {
      body: {
        action: 'invite',
        email: 'staff@example.com',
        full_name: 'Staff User',
        role: 'Manager'
      }
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'Pending');
  });
  assert.equal(edgeCalls.length, 1);
  assert.equal(edgeCalls[0].name, 'invite-user');
  assert.deepEqual(edgeCalls[0].options.body, {
    action: 'invite',
    email: 'staff@example.com',
    full_name: 'Staff User',
    role: 'Manager'
  });
  assert.deepEqual(edgeCalls[0].options.headers, {
    'x-actor-access-token': 'staff-token'
  });
});

test('face checks and account-status transitions validate inputs before the Edge workflow', async () => {
  const { app, edgeCalls } = createTestApp({
    edgeResult: body => ({
      data: body.action === 'check_face'
        ? { registered: false }
        : { user_id: body.user_id, status: 'Deactivated' },
      error: null
    })
  });
  const descriptor = Array(128).fill(0.01);
  await withServer(app, async baseUrl => {
    const invalidFaceCheck = await request(baseUrl, '/api/admin/user-management', {
      body: { action: 'check_face', descriptor: [2] }
    });
    assert.equal(invalidFaceCheck.status, 422);
    assert.equal(edgeCalls.length, 0);

    const faceCheck = await request(baseUrl, '/api/admin/user-management', {
      body: { action: 'check_face', descriptor }
    });
    assert.equal(faceCheck.status, 200);
    assert.deepEqual(await faceCheck.json(), { registered: false });

    const invalidDeactivation = await request(baseUrl, '/api/admin/user-management', {
      body: { action: 'deactivate', user_id: TARGET_ID, reason: '  ' }
    });
    assert.equal(invalidDeactivation.status, 422);

    const deactivation = await request(baseUrl, '/api/admin/user-management', {
      body: { action: 'deactivate', user_id: TARGET_ID, reason: 'Access revoked' }
    });
    assert.equal(deactivation.status, 200);
    assert.deepEqual(await deactivation.json(), {
      user_id: TARGET_ID,
      status: 'Deactivated'
    });
  });
  assert.deepEqual(edgeCalls.map(call => call.options.body.action), [
    'check_face',
    'deactivate'
  ]);
});

test('verification payloads validate nested fields, face data, and actor-owned evidence paths', async () => {
  const { app, edgeCalls } = createTestApp({
    edgeResult: {
      data: {
        invitation_id: TARGET_ID,
        verification_record_id: ADMIN_ID,
        status: 'Pending'
      },
      error: null
    }
  });
  const verificationRecord = {
    applicant_name: 'Staff User',
    id_type: 'National ID',
    id_number_masked: '****1234',
    ocr_summary: {
      full_name: 'Staff User',
      dob: '1990-01-02',
      address: 'Example',
      ocr_passed: true
    },
    face_scan_passed: true,
    face_match_score: 97,
    face_match_result: 'match',
    override_used: false,
    override_reason: null,
    id_image_path: `${ADMIN_ID}/${FOLDER_ID}/id.jpg`,
    selfie_path: `${ADMIN_ID}/${FOLDER_ID}/selfie.jpg`,
    consent_given: true
  };
  await withServer(app, async baseUrl => {
    const invalid = await request(baseUrl, '/api/admin/user-management', {
      body: {
        action: 'invite',
        email: 'staff@example.com',
        full_name: 'Staff User',
        role: 'Manager',
        verification_record: {
          ...verificationRecord,
          id_number: 'raw-private-id'
        }
      }
    });
    assert.equal(invalid.status, 422);
    assert.equal(edgeCalls.length, 0);

    const response = await request(baseUrl, '/api/admin/user-management', {
      body: {
        action: 'invite',
        email: 'staff@example.com',
        full_name: 'Staff User',
        role: 'Manager',
        verification_record: verificationRecord
      }
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).verification_record_id, ADMIN_ID);
  });
  assert.equal(edgeCalls.length, 1);
});

test('role changes use the server-only role gateway with validated role and reason', async () => {
  const { app, rpcCalls } = createTestApp({
    rpcResults: {
      costtrack_api_update_profile_role: { data: true, error: null }
    }
  });
  await withServer(app, async baseUrl => {
    const invalid = await request(baseUrl, `/api/admin/users/${TARGET_ID}/role`, {
      method: 'PATCH',
      body: { role: 'Cashier', reason: 'Changed role' }
    });
    assert.equal(invalid.status, 422);
    assert.equal(rpcCalls.length, 0);

    const response = await request(baseUrl, `/api/admin/users/${TARGET_ID}/role`, {
      method: 'PATCH',
      body: { role: 'Manager', reason: 'Role reassignment' }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { changed: true });
  });
  assert.deepEqual(rpcCalls, [{
    name: 'costtrack_api_update_profile_role',
    args: {
      actor_user_id: ADMIN_ID,
      target_user_id: TARGET_ID,
      new_role: 'Manager',
      reason: 'Role reassignment'
    }
  }]);
});

test('POS and business-event settings use the administrator gateway and enforce value ranges', async () => {
  const { app, rpcCalls } = createTestApp({
    rpcResults: {
      costtrack_api_update_pos_setting: args => ({
        data: {
          id: 'large-sale-setting',
          setting_key: args.setting_key_value,
          setting_value: args.setting_value_value,
          setting_type: 'number',
          description: 'Large sale threshold',
          is_system: true,
          updated_at: '2026-03-10T12:00:00Z'
        },
        error: null
      })
    }
  });
  await withServer(app, async baseUrl => {
    const invalid = await request(
      baseUrl,
      '/api/admin/pos-settings/business_event_daily_waste_count_threshold',
      { method: 'PATCH', body: { value: '1001' } }
    );
    assert.equal(invalid.status, 422);
    assert.equal((await invalid.json()).code, 'VALIDATION_ERROR');
    assert.equal(rpcCalls.length, 0);

    const response = await request(
      baseUrl,
      '/api/admin/pos-settings/business_event_large_sale_threshold',
      { method: 'PATCH', body: { value: '25000.50' } }
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).setting.setting_value, '25000.50');
  });
  assert.deepEqual(rpcCalls, [{
    name: 'costtrack_api_update_pos_setting',
    args: {
      actor_user_id: ADMIN_ID,
      setting_key_value: 'business_event_large_sale_threshold',
      setting_value_value: '25000.50'
    }
  }]);

  const { app: managerApp, rpcCalls: managerCalls } = createTestApp({ role: 'Manager' });
  await withServer(managerApp, async baseUrl => {
    const response = await request(
      baseUrl,
      '/api/admin/pos-settings/business_event_production_delay_minutes',
      { method: 'PATCH', body: { value: '45' } }
    );
    assert.equal(response.status, 403);
  });
  assert.equal(managerCalls.length, 0);
});

test('notification changes validate keys, preserve role authorization, and reject missing notifications', async () => {
  const { app, rpcCalls } = createTestApp({
    rpcResults: {
      costtrack_api_mark_notifications_read: { data: 1, error: null },
      costtrack_api_resolve_notifications: {
        data: null,
        error: { code: 'P0002', message: 'Notification not found.' }
      }
    }
  });
  const key = 'system:5ac1c52c-0f47-4a77-890e-5f5e9786c3fd';
  await withServer(app, async baseUrl => {
    const invalid = await request(baseUrl, '/api/notifications/read', {
      body: { notification_keys: ['  '] }
    });
    assert.equal(invalid.status, 422);
    assert.equal(rpcCalls.length, 0);

    const readResponse = await request(baseUrl, '/api/notifications/read', {
      body: { notification_keys: [key] }
    });
    assert.equal(readResponse.status, 200);
    assert.deepEqual(await readResponse.json(), { updatedCount: 1 });

    const resolveResponse = await request(baseUrl, '/api/notifications/resolve', {
      body: { notification_keys: [key] }
    });
    assert.equal(resolveResponse.status, 404);
    assert.equal((await resolveResponse.json()).code, 'NOTIFICATION_NOT_FOUND');
  });
  assert.deepEqual(rpcCalls.map(call => call.name), [
    'costtrack_api_mark_notifications_read',
    'costtrack_api_resolve_notifications'
  ]);
});

test('verification evidence writes are authenticated, size-limited, signature-checked, and actor-scoped', async () => {
  const { app, storageCalls } = createTestApp();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  await withServer(app, async baseUrl => {
    const upload = await request(
      baseUrl,
      `/api/admin/verification-evidence/${FOLDER_ID}/id`,
      {
        method: 'POST',
        body: png,
        headers: { 'content-type': 'image/png' }
      }
    );
    assert.equal(upload.status, 201);
    assert.deepEqual(await upload.json(), {
      path: `${ADMIN_ID}/${FOLDER_ID}/id.png`
    });

    const malformed = await request(
      baseUrl,
      `/api/admin/verification-evidence/${FOLDER_ID}/selfie`,
      {
        method: 'POST',
        body: Buffer.from('not an image'),
        headers: { 'content-type': 'image/png' }
      }
    );
    assert.equal(malformed.status, 422);

    const foreignPathResponse = await request(baseUrl, '/api/admin/verification-evidence', {
      method: 'DELETE',
      body: { paths: [`${TARGET_ID}/${FOLDER_ID}/id.png`] }
    });
    assert.equal(foreignPathResponse.status, 422);
  });
  assert.equal(storageCalls.length, 1);
  assert.equal(storageCalls[0].action, 'upload');
  assert.equal(storageCalls[0].bucket, 'verification-evidence');
});
