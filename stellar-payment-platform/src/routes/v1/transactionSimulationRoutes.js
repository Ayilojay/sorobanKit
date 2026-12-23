'use strict';

const express = require('express');
const { ApiError } = require('../../errors');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { requireJson } = require('../../middleware/requireJson');
const { validateSchema } = require('../../middleware/validateSchema');
const { paymentSimulationSchema } = require('../../schemas/transactionSimulationSchema');
const { simulatePayment } = require('../../services/transactionSimulationService');

const router = express.Router();

const requireApiKey = (req, res, next) => {
  if (!req.apiKeyRecord) {
    return next(new ApiError('UNAUTHENTICATED', 'A valid API key is required'));
  }
  return next();
};

/**
 * @openapi
 * /payments/simulate:
 *   post:
 *     tags:
 *       - v1
 *     summary: Simulate a payment-router invocation without submitting it
 *     description: Requires an API key with write scope. Simulates route_payment against the configured Soroban network without signing or submitting.
 *     responses:
 *       200:
 *         description: Simulation completed; data.status is ready or rejected.
 *       401:
 *         description: A valid API key is required.
 *       422:
 *         description: The request fields are invalid.
 */
router.post(
  '/payments/simulate',
  requireApiKey,
  requireJson,
  validateSchema({ body: paymentSimulationSchema }),
  asyncHandler(async (req, res) => {
    const result = await simulatePayment(req.body);
    return res.status(200).json({ success: true, data: result });
  }),
);

module.exports = router;
