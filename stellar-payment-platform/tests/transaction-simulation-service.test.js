'use strict';

const mockTransaction = { operations: [{ type: 'invokeHostFunction' }] };
const mockServer = {
  getAccount: jest.fn(),
  simulateTransaction: jest.fn(),
};

jest.mock('@stellar/stellar-sdk', () => ({
  Address: jest.fn((address) => ({ toScVal: () => ({ address }) })),
  BASE_FEE: '100',
  Contract: jest.fn((contractId) => ({
    call: jest.fn((method, ...args) => ({ contractId, method, args })),
  })),
  Networks: { TESTNET: 'testnet' },
  StrKey: {
    isValidEd25519PublicKey: (value) => typeof value === 'string' && value.startsWith('G'),
    isValidContract: (value) => typeof value === 'string' && value.startsWith('C'),
  },
  TransactionBuilder: jest.fn(() => ({
    addOperation: jest.fn().mockReturnThis(),
    setTimeout: jest.fn().mockReturnThis(),
    build: jest.fn(() => mockTransaction),
  })),
  nativeToScVal: jest.fn((value) => value),
  rpc: { Server: jest.fn(() => mockServer) },
}));

const { MAX_I128, paymentSimulationSchema } = require('../src/schemas/transactionSimulationSchema');
const { classifySimulationFailure, simulatePayment } = require('../src/services/transactionSimulationService');

const sender = `G${'A'.repeat(55)}`;
const recipient = `G${'B'.repeat(55)}`;
const tokenAddress = `C${'A'.repeat(55)}`;
const contractId = `C${'B'.repeat(55)}`;
const request = {
  sender,
  recipient,
  token_address: tokenAddress,
  amount: '100',
};

describe('payment simulation schema', () => {
  test('accepts the largest positive i128 amount', () => {
    expect(paymentSimulationSchema.safeParse({ ...request, amount: MAX_I128.toString() }).success).toBe(true);
  });

  test.each(['0', '-1', '1.5', 'not-an-integer', (MAX_I128 + 1n).toString()])(
    'rejects invalid amount %s',
    (amount) => {
      expect(paymentSimulationSchema.safeParse({ ...request, amount }).success).toBe(false);
    },
  );
});

describe('classifySimulationFailure', () => {
  test('maps insufficient fee failures', () => {
    expect(classifySimulationFailure({ error: 'tx_insufficient_fee' })).toMatchObject({
      category: 'fee',
      code: 'INSUFFICIENT_FEE',
    });
  });

  test('maps known contract errors', () => {
    expect(classifySimulationFailure({ error: 'Error(Contract, #2)' })).toMatchObject({
      category: 'balance',
      code: 'INSUFFICIENT_BALANCE',
    });
  });
});

describe('simulatePayment', () => {
  const originalEnvironment = {
    contractId: process.env.CONTRACT_ID,
    rpcUrl: process.env.SOROBAN_RPC_URL,
  };
  beforeEach(() => {
    process.env.CONTRACT_ID = contractId;
    process.env.SOROBAN_RPC_URL = 'https://rpc.example.test';
    mockServer.getAccount.mockResolvedValue({ accountId: sender });
    mockServer.simulateTransaction.mockReset();
  });

  afterEach(() => {
    if (originalEnvironment.contractId === undefined) delete process.env.CONTRACT_ID;
    else process.env.CONTRACT_ID = originalEnvironment.contractId;
    if (originalEnvironment.rpcUrl === undefined) delete process.env.SOROBAN_RPC_URL;
    else process.env.SOROBAN_RPC_URL = originalEnvironment.rpcUrl;
  });

  test('simulates route_payment and does not submit the transaction', async () => {
    mockServer.simulateTransaction.mockResolvedValue({
      result: { retval: {} },
      transactionData: {},
      minResourceFee: 100,
      latestLedger: 10,
    });

    const result = await simulatePayment(request);

    expect(result).toMatchObject({
      status: 'ready',
      function: 'route_payment',
      minimum_fee_stroops: '100',
      latest_ledger: 10,
    });
    expect(mockServer.simulateTransaction).toHaveBeenCalledTimes(1);
    expect(mockServer.simulateTransaction).toHaveBeenCalledWith(mockTransaction);
    expect(Object.keys(mockServer)).toEqual(['getAccount', 'simulateTransaction']);
  });

  test('returns a structured rejection for contract failures', async () => {
    mockServer.simulateTransaction.mockResolvedValue({ error: 'Error(Contract, #2)' });

    await expect(simulatePayment(request)).resolves.toMatchObject({
      status: 'rejected',
      failure: { category: 'balance', code: 'INSUFFICIENT_BALANCE' },
    });
    expect(mockServer.simulateTransaction).toHaveBeenCalledTimes(1);
  });

  test('returns a structured rejection for insufficient fees', async () => {
    mockServer.simulateTransaction.mockResolvedValue({ error: 'tx_insufficient_fee' });

    await expect(simulatePayment(request)).resolves.toMatchObject({
      status: 'rejected',
      failure: { category: 'fee', code: 'INSUFFICIENT_FEE' },
    });
  });
});
