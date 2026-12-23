'use strict';

const express = require('express');
const request = require('supertest');
const { errorBody } = require('../src/errors');

jest.mock('@stellar/stellar-sdk', () => ({
  StrKey: {
    isValidEd25519PublicKey: (value) => typeof value === 'string' && value.startsWith('G'),
    isValidContract: (value) => typeof value === 'string' && value.startsWith('C'),
  },
}));

const mockSimulatePayment = jest.fn();
jest.mock('../src/services/transactionSimulationService', () => ({
  simulatePayment: (...args) => mockSimulatePayment(...args),
}));

const transactionSimulationRoutes = require('../src/routes/v1/transactionSimulationRoutes');

const payload = {
  sender: `G${'A'.repeat(55)}`,
  recipient: `G${'B'.repeat(55)}`,
  token_address: `C${'C'.repeat(55)}`,
  amount: '100',
};

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.get('x-api-key') === 'test-key') req.apiKeyRecord = { id: 'test-key' };
    next();
  });
  app.use(transactionSimulationRoutes);
  app.use((error, _req, res, _next) => {
    res.status(error.statusCode || 500).json(
      errorBody(error.code || 'INTERNAL_ERROR', error.message, { retryable: false }),
    );
  });
  return app;
};

describe('POST /payments/simulate', () => {
  beforeEach(() => {
    mockSimulatePayment.mockReset();
  });

  test('requires an API key', async () => {
    const response = await request(buildApp()).post('/payments/simulate').send(payload);

    expect(response.status).toBe(401);
    expect(mockSimulatePayment).not.toHaveBeenCalled();
  });

  test('rejects malformed amounts before calling the simulation service', async () => {
    const response = await request(buildApp())
      .post('/payments/simulate')
      .set('x-api-key', 'test-key')
      .send({ ...payload, amount: '1.25' });

    expect(response.status).toBe(422);
    expect(mockSimulatePayment).not.toHaveBeenCalled();
  });

  test('returns the simulation result for an authenticated request', async () => {
    const result = { status: 'ready', function: 'route_payment' };
    mockSimulatePayment.mockResolvedValue(result);

    const response = await request(buildApp())
      .post('/payments/simulate')
      .set('x-api-key', 'test-key')
      .send(payload);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, data: result });
    expect(mockSimulatePayment).toHaveBeenCalledWith(payload);
  });
});
