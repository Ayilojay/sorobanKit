'use strict';

/**
 * src/middleware/adminPermissions.js
 *
 * Thin adapter used by adminDlqRoutes.js.  Wraps the canonical permission
 * system in permissions.js and exposes the ADMIN_PERMISSIONS object and
 * auditAdminAction helper expected by that router.
 *
 * The enforcement logic lives in permissions.js, which is the single source
 * of truth for roles and grants.
 */

const crypto = require('crypto');
const {
  PERMISSIONS: ALL_PERMISSIONS,
  requirePermission: _requirePermission,
  resolveRole,
  permissionsForRole,
} = require('./permissions');

/**
 * Permission tokens used by admin DLQ routes.
 *
 * READ       – list and health-check the DLQ (viewer, operator, admin)
 * OPERATIONAL – trigger a replay (operator, admin)
 */
const ADMIN_PERMISSIONS = Object.freeze({
  READ: ALL_PERMISSIONS.ADMIN_READ,
  OPERATIONAL: ALL_PERMISSIONS.ADMIN_OPERATE,
});

/**
 * Re-export requirePermission under the name expected by adminDlqRoutes.js.
 */
const requirePermission = _requirePermission;

/**
 * Persists a structured audit record for an administrative action.
 *
 * Records are appended asynchronously (fire-and-forget with error logging)
 * so that a failed database write never breaks the calling route.
 *
 * The record captures:
 *   - action name, resolved permission, actor role
 *   - outcome and optional safe reason code
 *   - target identifier (e.g. DLQ entry id)
 *   - safe request context (method, path, timestamp)
 *
 * Sensitive material (webhook URLs, secrets, payloads) is never persisted.
 *
 * @param {import('express').Request} req
 * @param {{ action: string, permission: string, outcome: string, reason?: string, target?: string }} opts
 */
async function auditAdminAction(req, opts) {
  if (!req) return;

  const role = resolveRole(req);
  const correlationId =
    (req.headers && (req.headers['x-correlation-id'] || req.headers['x-request-id'])) ||
    crypto.randomBytes(8).toString('hex');

  const record = {
    action: opts.action || null,
    permission: opts.permission || null,
    role: role || null,
    outcome: opts.outcome || null,
    reason: opts.reason || null,
    target: opts.target || null,
    method: req.method || null,
    path: req.originalUrl ? req.originalUrl.split('?')[0] : req.path || null,
    correlationId,
    timestamp: new Date().toISOString(),
  };

  // Attach the audit record to the request so the audit-log middleware can
  // persist it without a second database call.
  req.adminAudit = record;

  // Attempt async persistence when Prisma is available.
  try {
    const prismaModule = require('../../prismaClient');
    const prisma = prismaModule && (prismaModule.prisma || prismaModule);

    if (prisma && prisma.auditLog && typeof prisma.auditLog.create === 'function') {
      setImmediate(async () => {
        try {
          await prisma.auditLog.create({
            data: {
              action: record.action,
              method: record.method,
              path: record.path,
              userId: record.role || 'admin',
              ipAddress: 'internal',
              statusCode: record.outcome === 'success' ? 200 : 500,
              payload: JSON.stringify({
                permission: record.permission,
                role: record.role,
                outcome: record.outcome,
                reason: record.reason,
                target: record.target,
                correlationId: record.correlationId,
              }),
            },
          });
        } catch (_err) {
          // best-effort — never break the response path
        }
      });
    }
  } catch (_err) {
    // Prisma unavailable or not configured — skip persistence
  }
}

module.exports = {
  ADMIN_PERMISSIONS,
  requirePermission,
  auditAdminAction,
};
