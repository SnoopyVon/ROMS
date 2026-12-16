const express = require('express');
const { ApiError } = require('../errors/api-error');
const { requireRoles } = require('../middleware/require-staff');
const { validateRequest } = require('../middleware/validate-request');
const { mapOperationalDatabaseError, requireServiceClient } = require('../operations/database-errors');

const STAFF_ROLES = [
  'Administrator',
  'Manager',
  'Receptionist',
  'Inventory Clerk',
  'Chef / Kitchen Staff'
];
const ADMIN_ROLES = ['Administrator', 'Manager'];
const notificationKeysSchema = {
  body: {
    notification_keys: {
      type: 'array',
      required: true,
      minItems: 1,
      maxItems: 500,
      items: {
        type: 'text',
        required: true,
        minLength: 1,
        maxLength: 300,
        rules: [{
          validate: key => /^[A-Za-z0-9._:-]+$/.test(key),
          code: 'INVALID_NOTIFICATION_KEY',
          message: 'A notification key contains unsupported characters.'
        }]
      }
    }
  }
};

function createNotificationRouter({ requireStaff }) {
  const router = express.Router();
  router.use(requireStaff);

  async function callRpc(request, functionName, args = {}) {
    let result;
    try {
      result = await requireServiceClient(request).rpc(functionName, {
        actor_user_id: request.staff.userId,
        ...args
      });
    } catch (error) {
      throw mapOperationalDatabaseError(error, `Notification ${functionName}`);
    }
    if (result.error) {
      if (result.error.code === 'P0002') {
        throw new ApiError('One or more notifications no longer exist.', {
          statusCode: 404,
          code: 'NOTIFICATION_NOT_FOUND'
        });
      }
      throw mapOperationalDatabaseError(result.error, `Notification ${functionName}`);
    }
    return result.data;
  }

  router.get('/read-state', requireRoles(...STAFF_ROLES), async (request, response) => {
    const keys = await callRpc(request, 'costtrack_api_notification_read_keys');
    if (!Array.isArray(keys) || keys.some(key => typeof key !== 'string')) {
      throw new ApiError('The notification service returned invalid read state.', {
        statusCode: 502,
        code: 'UPSTREAM_INVALID_RESPONSE'
      });
    }
    return response.status(200).json({ keys });
  });

  router.get('/resolved-state', requireRoles(...ADMIN_ROLES), async (request, response) => {
    const keys = await callRpc(request, 'costtrack_api_notification_resolved_keys');
    if (!Array.isArray(keys)) {
      throw new ApiError('The notification service returned invalid resolved state.', {
        statusCode: 502,
        code: 'UPSTREAM_INVALID_RESPONSE'
      });
    }
    return response.status(200).json({ keys });
  });

  for (const [action, functionName] of [
    ['read', 'costtrack_api_mark_notifications_read'],
    ['unread', 'costtrack_api_mark_notifications_unread']
  ]) {
    router.post(
      `/${action}`,
      requireRoles(...STAFF_ROLES),
      validateRequest(notificationKeysSchema),
      async (request, response) => {
        const count = await callRpc(request, functionName, {
          notification_keys: request.body.notification_keys
        });
        if (!Number.isInteger(count) || count < 0) {
          throw new ApiError('The notification service returned an invalid update count.', {
            statusCode: 502,
            code: 'UPSTREAM_INVALID_RESPONSE'
          });
        }
        return response.status(200).json({ updatedCount: count });
      }
    );
  }

  router.post(
    '/resolve',
    requireRoles(...ADMIN_ROLES),
    validateRequest(notificationKeysSchema),
    async (request, response) => {
      const count = await callRpc(request, 'costtrack_api_resolve_notifications', {
        notification_keys: request.body.notification_keys
      });
      if (!Number.isInteger(count) || count < 0) {
        throw new ApiError('The notification service returned an invalid resolution count.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ updatedCount: count });
    }
  );

  router.post(
    '/pos-refresh',
    requireRoles(...ADMIN_ROLES),
    validateRequest({ body: {} }),
    async (request, response) => {
      const count = await callRpc(request, 'costtrack_api_refresh_pos_notifications');
      if (!Number.isInteger(count) || count < 0) {
        throw new ApiError('The notification service returned an invalid refresh count.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ createdCount: count });
    }
  );

  return router;
}

module.exports = { createNotificationRouter };
