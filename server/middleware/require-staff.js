const { ApiError } = require('../errors/api-error');

function createRequireStaff(authenticateStaff, serviceClient) {
  return async function requireStaff(request, response, next) {
    if (typeof authenticateStaff !== 'function') {
      return next(new ApiError('Staff authentication is not configured.', {
        statusCode: 503,
        code: 'AUTHENTICATION_UNAVAILABLE'
      }));
    }

    const authorization = request.get('authorization') || '';
    const tokenMatch = /^Bearer ([^\s]+)$/i.exec(authorization);
    if (!tokenMatch) {
      return next(new ApiError('A valid staff session is required.', {
        statusCode: 401,
        code: 'AUTHENTICATION_REQUIRED'
      }));
    }

    try {
      const staff = await authenticateStaff(tokenMatch[1]);
      if (!staff?.userId || !staff.role || !staff.client) {
        return next(new ApiError('A valid active staff account is required.', {
          statusCode: 401,
          code: 'INVALID_STAFF_SESSION'
        }));
      }
      request.staff = { userId: staff.userId, role: staff.role };
      request.supabase = staff.client;
      request.serviceClient = serviceClient;
      return next();
    } catch (error) {
      console.error('Staff API authentication failed.', error?.code || error?.name || 'unknown_error');
      return next(new ApiError('Staff access could not be verified right now.', {
        statusCode: 503,
        code: 'AUTHENTICATION_UNAVAILABLE'
      }));
    }
  };
}

function requireRoles(...roles) {
  const allowedRoles = new Set(roles);
  return function requireAllowedRole(request, response, next) {
    if (!allowedRoles.has(request.staff?.role)) {
      return next(new ApiError('Your staff role cannot perform this action.', {
        statusCode: 403,
        code: 'FORBIDDEN'
      }));
    }
    return next();
  };
}

module.exports = { createRequireStaff, requireRoles };
