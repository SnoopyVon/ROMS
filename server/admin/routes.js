const express = require('express');
const { ApiError, ValidationError } = require('../errors/api-error');
const { requireRoles } = require('../middleware/require-staff');
const { validateRequest } = require('../middleware/validate-request');
const { validateRequestParts } = require('../validators/schema');
const { mapOperationalDatabaseError, requireServiceClient } = require('../operations/database-errors');

const STAFF_ROLES = [
  'Administrator',
  'Manager',
  'Receptionist',
  'Inventory Clerk',
  'Chef / Kitchen Staff'
];
const INVITABLE_ROLES = STAFF_ROLES.filter(role => role !== 'Administrator');
const POS_SETTING_RULES = {
  pos_max_shift_hours: { min: 1, max: 72, integer: true },
  pos_extra_pax_rate: { min: 0, max: 1000000 },
  pos_service_charge_mode: { values: ['none', 'percent', 'per_head'] },
  pos_service_charge_percent: { min: 0, max: 100 },
  pos_service_charge_per_head: { min: 0, max: 10000 },
  business_event_large_sale_threshold: { min: 1, max: 1000000 },
  business_event_daily_waste_count_threshold: { min: 1, max: 1000, integer: true },
  business_event_production_delay_minutes: { min: 1, max: 1440, integer: true }
};
const FACE_RESULTS = ['match', 'manual_review', 'no_match', 'unable'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const EVIDENCE_FOLDER_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';

function patternRule(pattern, message, code = 'INVALID_VALUE') {
  return { validate: value => pattern.test(value), message, code };
}

function emailField() {
  return {
    type: 'text',
    required: true,
    minLength: 3,
    maxLength: 254,
    rules: [patternRule(EMAIL_PATTERN, 'A valid email address is required.', 'INVALID_EMAIL')]
  };
}

function verificationRecordField(actorId, { includeIdNumber = false, required = false } = {}) {
  const pathPrefix = UUID_PATTERN.test(actorId || '') ? actorId : 'invalid-actor';
  const idPathPattern = new RegExp(
    `^${pathPrefix}/${EVIDENCE_FOLDER_PATTERN}/id\\.(?:jpg|png)$`,
    'i'
  );
  const selfiePathPattern = new RegExp(
    `^${pathPrefix}/${EVIDENCE_FOLDER_PATTERN}/selfie\\.jpg$`,
    'i'
  );
  const fields = {
    applicant_name: { type: 'text', required: true, minLength: 1, maxLength: 160 },
    id_type: { type: 'text', required: true, minLength: 1, maxLength: 100 },
    id_number_masked: {
      type: 'text',
      required: true,
      nullable: true,
      maxLength: 8,
      rules: [patternRule(/^\*{4}[A-Za-z0-9]{1,4}$/, 'Only a masked ID number ending in at most four characters is allowed.')]
    },
    ocr_summary: {
      type: 'object',
      required: true,
      fields: {
        full_name: {
          type: 'text',
          maxLength: 160,
          rules: [patternRule(/^(?!data:image\/)/i, 'OCR summary text is invalid.')]
        },
        dob: {
          type: 'text',
          maxLength: 40,
          rules: [patternRule(/^(?!data:image\/)/i, 'OCR summary text is invalid.')]
        },
        address: {
          type: 'text',
          maxLength: 1000,
          rules: [patternRule(/^(?!data:image\/)/i, 'OCR summary text is invalid.')]
        },
        ocr_passed: { type: 'boolean', required: true }
      }
    },
    face_scan_passed: { type: 'boolean' },
    face_match_score: { type: 'number', required: true, nullable: true, min: 0, max: 100 },
    face_match_result: { type: 'enumeration', values: FACE_RESULTS, required: true },
    override_used: { type: 'boolean', required: true },
    override_reason: { type: 'text', required: true, nullable: true, maxLength: 500 },
    id_image_path: {
      type: 'text',
      required: true,
      maxLength: 256,
      rules: [patternRule(idPathPattern, 'Verification image paths must be in this Administrator’s private evidence folder.')]
    },
    selfie_path: {
      type: 'text',
      required: true,
      maxLength: 256,
      rules: [patternRule(selfiePathPattern, 'Verification image paths must be in this Administrator’s private evidence folder.')]
    },
    consent_given: {
      type: 'boolean',
      required: true,
      rules: [{
        validate: value => value === true,
        code: 'CONSENT_REQUIRED',
        message: 'The applicant’s consent is required for ID verification.'
      }]
    },
    face_descriptor: {
      type: 'array',
      nullable: true,
      minItems: 128,
      maxItems: 128,
      items: { type: 'number', min: -1, max: 1 }
    }
  };
  if (includeIdNumber) {
    fields.id_number = { type: 'text', required: true, minLength: 1, maxLength: 64 };
  }
  return { type: 'object', required, nullable: !required, fields };
}

function userManagementSchema(action, actorId) {
  const body = {
    action: { type: 'enumeration', values: [action], required: true }
  };
  if (action === 'invite' || action === 'create_account') {
    body.email = emailField();
    body.full_name = { type: 'text', required: true, minLength: 1, maxLength: 160 };
    body.role = {
      type: 'enumeration',
      values: action === 'invite' ? INVITABLE_ROLES : STAFF_ROLES,
      required: true
    };
    body.verification_record = verificationRecordField(actorId, {
      includeIdNumber: action === 'create_account',
      required: action === 'create_account'
    });
    if (action === 'create_account') {
      body.password = { type: 'text', required: true, minLength: 8, maxLength: 72 };
    }
  } else if (action === 'check_face') {
    body.descriptor = {
      type: 'array',
      required: true,
      minItems: 128,
      maxItems: 128,
      items: { type: 'number', min: -1, max: 1 }
    };
  } else if (action === 'resend' || action === 'cancel') {
    body.invitation_id = {
      type: 'text',
      required: true,
      minLength: 36,
      maxLength: 36,
      rules: [patternRule(UUID_PATTERN, 'A valid invitation ID is required.', 'INVALID_ID')]
    };
  } else if (action === 'deactivate' || action === 'reactivate' || action === 'remove_user') {
    body.user_id = {
      type: 'text',
      required: true,
      minLength: 36,
      maxLength: 36,
      rules: [patternRule(UUID_PATTERN, 'A valid user ID is required.', 'INVALID_ID')]
    };
    if (action !== 'remove_user') {
      body.reason = {
        type: 'text',
        required: action === 'deactivate',
        maxLength: 500
      };
    }
  }
  return { body };
}

function verificationRecordBusinessIssues(body, action) {
  const record = body.verification_record;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return [];
  const issues = [];
  const addIssue = (field, message) => {
    issues.push({ field: `body.verification_record.${field}`, code: 'BUSINESS_RULE_VIOLATION', message });
  };
  const score = record.face_match_score;
  const result = record.face_match_result;
  const scoreIsValid = (result === 'match' && score !== null && score >= 85)
    || (result === 'manual_review' && score !== null && score >= 70 && score < 85)
    || (result === 'no_match' && score !== null && score < 70)
    || (result === 'unable' && score === null);
  if (!scoreIsValid || result === 'no_match') {
    addIssue('face_match_score', 'The face result does not meet the required verification range.');
  }
  const faceCheckPassed = result === 'match' && score >= 85
    || result === 'unable' && record.face_scan_passed === true;
  const requiresOverride = record.ocr_summary?.ocr_passed !== true || !faceCheckPassed;
  if (requiresOverride && record.override_used !== true) {
    addIssue('override_used', 'Manual review requires an Administrator override reason.');
  }
  if (record.override_used === true) {
    if (typeof record.override_reason !== 'string'
      || record.override_reason.trim().length < 1
      || record.override_reason.trim().length > 500) {
      addIssue('override_reason', 'A manual override requires a reason.');
    }
  } else if (record.override_reason !== null) {
    addIssue('override_reason', 'An override reason is not allowed when no override is used.');
  }
  if (record.face_descriptor
    && action === 'invite'
    && (requiresOverride || record.override_used)) {
    addIssue('face_descriptor', 'A face login template requires successful identity checks without an override.');
  }
  if (action === 'create_account') {
    const completedFaceCheck = record.face_scan_passed === true
      && ((result === 'match' && score >= 85)
        || (result === 'manual_review' && score >= 70 && score < 85 && record.override_used));
    if (!completedFaceCheck || !Array.isArray(record.face_descriptor)) {
      addIssue('face_descriptor', 'A completed face scan and valid face template are required before creating this account.');
    }
    if (record.override_used
      ? record.ocr_summary?.ocr_passed === true && result !== 'manual_review'
      : record.ocr_summary?.ocr_passed !== true) {
      addIssue('override_used', 'Manual review requires a reason and cannot approve a failed face comparison.');
    }
  }
  return issues;
}

function validatePosSettingValue(key, value) {
  const rule = POS_SETTING_RULES[key];
  if (!rule) return false;
  if (rule.values) return rule.values.includes(value);
  const numericPattern = rule.integer
    ? /^(?:0|[1-9]\d*)$/
    : /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;
  if (!numericPattern.test(value)) return false;
  const number = Number(value);
  return Number.isFinite(number)
    && number >= rule.min
    && number <= rule.max;
}

function validateUserManagementAction(request, response, next) {
  const action = request.body?.action;
  const supportedActions = [
    'invite',
    'check_face',
    'create_account',
    'resend',
    'cancel',
    'deactivate',
    'reactivate',
    'remove_user'
  ];
  if (!supportedActions.includes(action)) {
    return next(new ValidationError([{
      field: 'body.action',
      code: 'INVALID_VALUE',
      message: 'A supported administrative action is required.'
    }]));
  }
  const schema = userManagementSchema(action, request.staff.userId);
  const issues = validateRequestParts(request, schema);
  if (action === 'invite' || action === 'create_account') {
    issues.push(...verificationRecordBusinessIssues(request.body, action));
  }
  if (action === 'deactivate' && typeof request.body.reason === 'string'
    && !request.body.reason.trim()) {
    issues.push({
      field: 'body.reason',
      code: 'REQUIRED_FIELD',
      message: 'A reason is required to deactivate a user.'
    });
  }
  if (issues.length) return next(new ValidationError(issues));
  return next();
}

function actorAccessToken(request) {
  const authorization = request.get('authorization') || '';
  const match = /^Bearer ([^\s]+)$/i.exec(authorization);
  if (!match) {
    throw new ApiError('A valid staff session is required.', {
      statusCode: 401,
      code: 'AUTHENTICATION_REQUIRED'
    });
  }
  return match[1];
}

async function invokeUserManagementFunction(request) {
  const serviceClient = requireServiceClient(request);
  if (typeof serviceClient.functions?.invoke !== 'function') {
    throw new ApiError('The administrative service is not configured.', {
      statusCode: 503,
      code: 'UPSTREAM_SERVICE_UNAVAILABLE'
    });
  }
  let result;
  try {
    result = await serviceClient.functions.invoke('invite-user', {
      body: request.body,
      headers: { 'x-actor-access-token': actorAccessToken(request) }
    });
  } catch (error) {
    console.error('Administrative user workflow request failed.', error?.name || 'unknown_error');
    throw new ApiError('The administrative user service is temporarily unavailable.', {
      statusCode: 502,
      code: 'UPSTREAM_SERVICE_ERROR'
    });
  }
  if (result.error) {
    const context = result.error.context;
    let errorBody = null;
    if (typeof context?.clone === 'function') {
      try {
        errorBody = await context.clone().json();
      } catch {
        errorBody = null;
      }
    }
    const statusCode = Number.isInteger(context?.status)
      && context.status >= 400 && context.status <= 599
      ? context.status
      : 502;
    const code = typeof errorBody?.code === 'string'
      && /^[a-z0-9_-]{1,64}$/i.test(errorBody.code)
      ? errorBody.code.toUpperCase()
      : 'UPSTREAM_SERVICE_ERROR';
    throw new ApiError(
      typeof errorBody?.message === 'string'
        ? errorBody.message
        : typeof errorBody?.error === 'string'
          ? errorBody.error
          : 'The administrative user request could not be completed.',
      { statusCode, code }
    );
  }
  if (!result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
    throw new ApiError('The administrative service returned an invalid response.', {
      statusCode: 502,
      code: 'UPSTREAM_INVALID_RESPONSE'
    });
  }
  return result.data;
}

function userManagementResultIsValid(action, body, data) {
  if (action === 'invite') {
    return typeof data.invitation_id === 'string'
      && UUID_PATTERN.test(data.invitation_id)
      && data.status === 'Pending'
      && (body.verification_record == null
        || (typeof data.verification_record_id === 'string'
          && UUID_PATTERN.test(data.verification_record_id)));
  }
  if (action === 'check_face') return data.registered === false;
  if (action === 'create_account') {
    return typeof data.profile_id === 'string'
      && UUID_PATTERN.test(data.profile_id)
      && typeof data.verification_record_id === 'string'
      && UUID_PATTERN.test(data.verification_record_id)
      && data.status === 'Active';
  }
  if (action === 'resend') {
    return data.invitation_id === body.invitation_id
      && data.status === 'Pending'
      && typeof data.expires_at === 'string'
      && Number.isFinite(Date.parse(data.expires_at));
  }
  if (action === 'cancel') {
    return data.invitation_id === body.invitation_id
      && data.status === 'Cancelled'
      && typeof data.account_removed === 'boolean'
      && (data.account_blocked === undefined || typeof data.account_blocked === 'boolean');
  }
  if (action === 'deactivate' || action === 'reactivate') {
    return data.status === (action === 'deactivate' ? 'Deactivated' : 'Active');
  }
  if (action === 'remove_user') {
    return data.user_id === body.user_id
      && data.status === 'Removed'
      && data.auth_removed === true;
  }
  return false;
}

function storageClient(request) {
  const serviceClient = requireServiceClient(request);
  if (!serviceClient.storage?.from) {
    throw new ApiError('Private evidence storage is not configured.', {
      statusCode: 503,
      code: 'UPSTREAM_SERVICE_UNAVAILABLE'
    });
  }
  return serviceClient.storage.from('verification-evidence');
}

function isImageSignatureValid(buffer, contentType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  if (contentType === 'image/jpeg') {
    return buffer.length >= 3
      && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (contentType === 'image/png') {
    return buffer.length >= 8
      && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  return false;
}

function createAdminRouter({ requireStaff }) {
  const router = express.Router();
  router.use(requireStaff, requireRoles('Administrator'));

  router.post('/user-management', validateUserManagementAction, async (request, response) => {
    const data = await invokeUserManagementFunction(request);
    if (!userManagementResultIsValid(request.body.action, request.body, data)) {
      throw new ApiError('The administrative service returned an invalid action result.', {
        statusCode: 502,
        code: 'UPSTREAM_INVALID_RESPONSE'
      });
    }
    return response.status(200).json(data);
  });

  router.patch(
    '/users/:id/role',
    validateRequest({
      params: {
        id: {
          type: 'text',
          required: true,
          minLength: 36,
          maxLength: 36,
          rules: [patternRule(UUID_PATTERN, 'A valid user ID is required.', 'INVALID_ID')]
        }
      },
      body: {
        role: { type: 'enumeration', values: STAFF_ROLES, required: true },
        reason: { type: 'text', required: true, minLength: 1, maxLength: 500 }
      }
    }),
    async (request, response) => {
      let result;
      try {
        result = await requireServiceClient(request).rpc('costtrack_api_update_profile_role', {
          actor_user_id: request.staff.userId,
          target_user_id: request.params.id,
          new_role: request.body.role,
          reason: request.body.reason.trim()
        });
      } catch (error) {
        throw mapOperationalDatabaseError(error, 'Staff role update');
      }
      if (result.error) throw mapOperationalDatabaseError(result.error, 'Staff role update');
      if (typeof result.data !== 'boolean') {
        throw new ApiError('The administrative service returned an invalid role update result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ changed: result.data });
    }
  );

  router.patch(
    '/pos-settings/:key',
    validateRequest({
      params: {
        key: {
          type: 'enumeration',
          values: Object.keys(POS_SETTING_RULES),
          required: true
        }
      },
      body: {
        value: { type: 'text', required: true, minLength: 1, maxLength: 32 }
      }
    }),
    async (request, response) => {
      if (!validatePosSettingValue(request.params.key, request.body.value)) {
        throw new ValidationError([{
          field: 'body.value',
          code: 'BUSINESS_RULE_VIOLATION',
          message: 'The setting value is outside its allowed format or range.'
        }]);
      }
      let result;
      try {
        result = await requireServiceClient(request).rpc('costtrack_api_update_pos_setting', {
          actor_user_id: request.staff.userId,
          setting_key_value: request.params.key,
          setting_value_value: request.body.value
        });
      } catch (error) {
        throw mapOperationalDatabaseError(error, 'POS setting update');
      }
      if (result.error) throw mapOperationalDatabaseError(result.error, 'POS setting update');
      if (!result.data || typeof result.data !== 'object'
        || result.data.setting_key !== request.params.key
        || typeof result.data.setting_value !== 'string') {
        throw new ApiError('The administrative service returned an invalid setting update result.', {
          statusCode: 502,
          code: 'UPSTREAM_INVALID_RESPONSE'
        });
      }
      return response.status(200).json({ setting: result.data });
    }
  );

  router.post(
    '/verification-evidence/:folderId/:kind',
    express.raw({ type: ['image/jpeg', 'image/png'], limit: '5mb' }),
    validateRequest({
      params: {
        folderId: {
          type: 'text',
          required: true,
          minLength: 36,
          maxLength: 36,
          rules: [patternRule(UUID_PATTERN, 'A valid evidence folder ID is required.', 'INVALID_ID')]
        },
        kind: { type: 'enumeration', values: ['id', 'selfie'], required: true }
      }
    }),
    async (request, response) => {
      const contentType = String(request.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!['image/jpeg', 'image/png'].includes(contentType)) {
        throw new ApiError('Verification evidence must be a JPG or PNG image.', {
          statusCode: 415,
          code: 'UNSUPPORTED_MEDIA_TYPE'
        });
      }
      if (!isImageSignatureValid(request.body, contentType)) {
        throw new ApiError('The uploaded verification image is empty or malformed.', {
          statusCode: 422,
          code: 'VALIDATION_ERROR'
        });
      }
      const actorId = request.staff.userId;
      if (!UUID_PATTERN.test(actorId)) {
        throw new ApiError('The active Administrator account has an invalid ID.', {
          statusCode: 401,
          code: 'INVALID_STAFF_SESSION'
        });
      }
      const fileName = request.params.kind === 'id'
        ? `id.${contentType === 'image/png' ? 'png' : 'jpg'}`
        : 'selfie.jpg';
      const path = `${actorId}/${request.params.folderId}/${fileName}`;
      let result;
      try {
        result = await storageClient(request).upload(path, request.body, {
          cacheControl: '3600',
          contentType,
          upsert: false
        });
      } catch (error) {
        console.error('Verification evidence upload failed.', error?.name || 'unknown_error');
        throw new ApiError('The verification image could not be stored securely.', {
          statusCode: 502,
          code: 'UPSTREAM_SERVICE_ERROR'
        });
      }
      if (result.error) {
        throw new ApiError('The verification image could not be stored securely.', {
          statusCode: result.error.statusCode === '409' ? 409 : 502,
          code: result.error.statusCode === '409' ? 'CONFLICT' : 'UPSTREAM_SERVICE_ERROR'
        });
      }
      return response.status(201).json({ path });
    }
  );

  router.delete(
    '/verification-evidence',
    validateRequest({
      body: {
        paths: {
          type: 'array',
          required: true,
          minItems: 1,
          maxItems: 2,
          items: {
            type: 'text',
            required: true,
            minLength: 1,
            maxLength: 256
          }
        }
      }
    }),
    async (request, response) => {
      const actorId = request.staff.userId;
      const pathPattern = new RegExp(
        `^${actorId}/${EVIDENCE_FOLDER_PATTERN}/(?:id\\.(?:jpg|png)|selfie\\.jpg)$`,
        'i'
      );
      if (!UUID_PATTERN.test(actorId)
        || request.body.paths.some(path => !pathPattern.test(path))
        || new Set(request.body.paths).size !== request.body.paths.length) {
        throw new ValidationError([{
          field: 'body.paths',
          code: 'INVALID_EVIDENCE_PATH',
          message: 'Only this Administrator’s verification evidence can be removed.'
        }]);
      }
      let result;
      try {
        result = await storageClient(request).remove(request.body.paths);
      } catch (error) {
        console.error('Verification evidence removal failed.', error?.name || 'unknown_error');
        throw new ApiError('The verification evidence could not be removed.', {
          statusCode: 502,
          code: 'UPSTREAM_SERVICE_ERROR'
        });
      }
      if (result.error) {
        throw new ApiError('The verification evidence could not be removed.', {
          statusCode: 502,
          code: 'UPSTREAM_SERVICE_ERROR'
        });
      }
      return response.status(200).json({ removedCount: request.body.paths.length });
    }
  );

  return router;
}

module.exports = { createAdminRouter };
