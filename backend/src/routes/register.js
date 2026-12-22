const express = require('express');
const { StrKey } = require('@stellar/stellar-sdk');
const { PrismaClient } = require('@prisma/client');
const { ApiError } = require('../errors');
const { rejectNestedObjects } = require('../middleware/rejectNestedObjects');

const router = express.Router();
const prisma = new PrismaClient();

// Soft-delete / username reuse semantics (issue #406):
// - A soft-deleted account keeps its address reserved for RESERVATION_MS.
// - During the reservation window, re-registration by the original owner is
//   treated as a restore and requires proof (the original memo).
// - After the reservation expires, the address becomes reusable by anyone.
// - All transitions run inside a transaction so concurrent delete/restore/
//   register calls cannot produce multiple owners.
const RESERVATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function isReservationActive(deletedAt) {
  if (!deletedAt) return false;
  return Date.now() - new Date(deletedAt).getTime() < RESERVATION_MS;
}

/**
 * @openapi
 * /register:
 *   post:
 *     summary: Register a Stellar address (or restore/reclaim a soft-deleted one)
 *     description: >
 *       Registers a Stellar Ed25519 public key. Re-registering an active address
 *       is idempotent. A soft-deleted address stays reserved for 30 days; during
 *       that window the original owner can restore it by supplying the original
 *       memo as proof. After the window expires the address is reusable by anyone.
 *       Nested JSON objects in the body are rejected.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [address]
 *             properties:
 *               address:
 *                 type: string
 *                 description: Stellar Ed25519 public key (G...)
 *               memo:
 *                 type: string
 *                 nullable: true
 *                 description: Optional memo; required as proof when restoring a reserved address
 *               tenantId:
 *                 type: string
 *                 description: Optional tenant identifier
 *           examples:
 *             newRegistration:
 *               summary: Register a new address
 *               value:
 *                 address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
 *                 memo: my-memo
 *             idempotent:
 *               summary: Re-register an already active address
 *               value:
 *                 address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
 *             restore:
 *               summary: Restore a reserved address (memo must match original)
 *               value:
 *                 address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
 *                 memo: my-memo
 *     responses:
 *       200:
 *         description: Already registered (idempotent) or restored
 *         content:
 *           application/json:
 *             examples:
 *               alreadyRegistered:
 *                 value: { ok: true, already_registered: true }
 *               restored:
 *                 value: { ok: true, already_registered: false, restored: true, address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF, memo: my-memo }
 *       201:
 *         description: Newly registered or reclaimed after reservation expiry
 *         content:
 *           application/json:
 *             examples:
 *               created:
 *                 value: { ok: true, already_registered: false, address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF, memo: my-memo }
 *               reused:
 *                 value: { ok: true, already_registered: false, reused: true, address: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF, memo: null }
 *       400:
 *         description: INVALID_INPUT - missing/invalid address or nested objects
 *       409:
 *         description: CONFLICT - address concurrently claimed; retry
 *       423:
 *         description: USERNAME_RESERVED - address reserved; restoration requires the original memo
 */
router.post('/register', rejectNestedObjects, async (req, res, next) => {
  try {
    const { address, memo, tenantId } = req.body || {};

    if (!address || typeof address !== 'string') {
      throw new ApiError('INVALID_INPUT', 'address is required');
    }

    if (!StrKey.isValidEd25519PublicKey(address)) {
      throw new ApiError('INVALID_INPUT', 'Invalid Stellar address');
    }

    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.account.findUnique({ where: { address } });

      if (existing && !existing.deletedAt) {
        // Idempotent re-registration: same username+address pair already exists.
        return { status: 200, body: { ok: true, already_registered: true } };
      }

      if (existing && existing.deletedAt) {
        if (isReservationActive(existing.deletedAt)) {
          // Reservation window: only the original owner may restore, and only
          // with proof (the memo recorded at original registration).
          const providedMemo = memo || null;
          if (providedMemo !== (existing.memo || null)) {
            throw new ApiError(
              'USERNAME_RESERVED',
              'Address is reserved; restoration requires the original memo as proof'
            );
          }

          const restored = await tx.account.update({
            where: { address },
            data: { deletedAt: null },
          });

          return {
            status: 200,
            body: {
              ok: true,
              already_registered: false,
              restored: true,
              address: restored.address,
              memo: restored.memo,
            },
          };
        }

        // Reservation expired: the address is reusable. Reclaim the record
        // atomically so a concurrent registration cannot also claim it.
        const reclaimed = await tx.account.updateMany({
          where: { address, deletedAt: existing.deletedAt },
          data: { memo: memo || null, deletedAt: null },
        });

        if (reclaimed.count === 0) {
          throw new ApiError('CONFLICT', 'Address was concurrently claimed; retry');
        }

        return {
          status: 201,
          body: {
            ok: true,
            already_registered: false,
            reused: true,
            address,
            memo: memo || null,
          },
        };
      }

      const account = await tx.account.create({
        data: { address, memo: memo || null },
      });

      return {
        status: 201,
        body: {
          ok: true,
          already_registered: false,
          address: account.address,
          memo: account.memo,
        },
      };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.RESERVATION_MS = RESERVATION_MS;
