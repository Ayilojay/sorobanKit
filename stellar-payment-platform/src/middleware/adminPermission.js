'use strict';

/**
 * src/middleware/adminPermission.js
 *
 * Thin adapter used by adminRoutes.js.  Wraps the canonical permission system
 * in permissions.js and exposes the flat PERMISSIONS object expected by that
 * router (READ / OPERATIONAL / CONFIGURATION).
 *
 * This module is intentionally a thin adapter — the enforcement logic lives
 * in permissions.js, which is the single source of truth.
 */

const {
  PERMISSIONS: ALL_PERMISSIONS,
  requirePermission: _requirePermission,
  resolveRole,
  permissionsForRole,
} = require('./permissions');

/**
 * Flat permission identifiers referenced by adminRoutes.js.
 *
 * Maps short names → canonical permission strings from permissions.js.
 */
const PERMISSIONS = Object.freeze({
  READ: ALL_PERMISSIONS.ADMIN_READ,
  OPERATIONAL: ALL_PERMISSIONS.ADMIN_OPERATE,
  CONFIGURATION: ALL_PERMISSIONS.ADMIN_CONFIGURE,
});

/**
 * Re-export requirePermission so callers import it from here.
 *
 * The underlying implementation in permissions.js is authoritative; this
 * re-export exists only to satisfy the import path in adminRoutes.js.
 */
const requirePermission = _requirePermission;

/**
 * Records a permission decision to the request's audit context.
 *
 * Attaches a non-sensitive snapshot of the authorization outcome so that
 * the audit-log middleware can persist it without duplicating the decision
 * logic.
 *
 * @param {import('express').Request} req
 * @param {{ permission: string, outcome: string, action?: string, metadata?: object }} decision
 */
function auditPermissionDecision(req, decision) {
  if (!req) return;

  const role = resolveRole(req);
  const permissions = permissionsForRole(role);

  req.authz = req.authz || {};
  req.authz.permission = decision.permission || null;
  req.authz.role = role;
  req.authz.permissions = permissions;
  req.authz.outcome = decision.outcome || null;
  req.authz.action = decision.action || null;
  if (decision.metadata && typeof decision.metadata === 'object') {
    req.authz.metadata = decision.metadata;
  }
}

module.exports = {
  PERMISSIONS,
  requirePermission,
  auditPermissionDecision,
};
