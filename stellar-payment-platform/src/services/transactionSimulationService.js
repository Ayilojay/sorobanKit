'use strict';

const {
  Address,
  BASE_FEE,
  Contract,
  Networks,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} = require('@stellar/stellar-sdk');
const { ApiError } = require('../errors');

const CONTRACT_FAILURES = {
  2: {
    category: 'balance',
    code: 'INSUFFICIENT_BALANCE',
    message: 'The sender has insufficient token balance.',
  },
  3: {
    category: 'validation',
    code: 'LIMIT_EXCEEDED',
    message: 'The payment exceeds a contract limit.',
  },
  5: {
    category: 'contract',
    code: 'CONTRACT_NOT_INITIALIZED',
    message: 'The payment contract is not initialized.',
  },
  6: {
    category: 'contract',
    code: 'PAYMENTS_PAUSED',
    message: 'The payment contract is paused.',
  },
  8: {
    category: 'validation',
    code: 'INVALID_RECIPIENT',
    message: 'The sender and recipient cannot be the same account.',
  },
  9: {
    category: 'validation',
    code: 'RECIPIENT_BLACKLISTED',
    message: 'The recipient is not eligible to receive payments.',
  },
  14: {
    category: 'contract',
    code: 'CONTRACT_FROZEN',
    message: 'The payment contract is frozen.',
  },
  15: {
    category: 'validation',
    code: 'AMOUNT_BELOW_MINIMUM',
    message: 'The payment amount is below the contract minimum.',
  },
  20: {
    category: 'validation',
    code: 'TOKEN_BLOCKED',
    message: 'The token is not enabled for routing.',
  },
};

function rpcDiagnosticText(simulation) {
  const values = [simulation && simulation.error, simulation && simulation.result?.error];
  return values
    .map((value) => {
      if (typeof value === 'string') return value;
      if (value && typeof value.message === 'string') return value.message;
      return '';
    })
    .filter(Boolean)
    .join(' ');
}

function classifySimulationFailure(simulation) {
  const diagnostic = rpcDiagnosticText(simulation);
  const normalized = diagnostic.toLowerCase();

  if (
    /tx_insufficient_fee|insufficient (?:base )?fee|fee too low|resource fee/.test(normalized)
  ) {
    return {
      category: 'fee',
      code: 'INSUFFICIENT_FEE',
      message: 'The transaction fee is insufficient for this invocation.',
    };
  }

  const contractCode = diagnostic.match(/Error\(Contract,\s*#(\d+)\)/i);
  const contractFailure = contractCode && CONTRACT_FAILURES[contractCode[1]];
  if (contractFailure) return contractFailure;

  if (/insufficient.*(?:balance|funds)/i.test(diagnostic)) {
    return CONTRACT_FAILURES[2];
  }

  return {
    category: 'contract',
    code: 'CONTRACT_REJECTED',
    message: 'The payment contract rejected this invocation.',
  };
}

function scalarString(value) {
  if (typeof value === 'string' || typeof value === 'bigint' || typeof value === 'number') {
    return String(value);
  }
  return undefined;
}

function simulationMetadata(simulation) {
  const minimumFee = scalarString(simulation.minResourceFee);
  return {
    ...(minimumFee !== undefined ? { minimum_fee_stroops: minimumFee } : {}),
    ...(simulation.latestLedger !== undefined
      ? { latest_ledger: simulation.latestLedger }
      : {}),
    ...(simulation.cost !== undefined ? { resource_cost: simulation.cost } : {}),
  };
}

function rejectedSimulation(failure, simulation = {}) {
  return {
    status: 'rejected',
    failure,
    ...simulationMetadata(simulation),
  };
}

function isMissingAccountError(error) {
  const message = error && typeof error.message === 'string' ? error.message : '';
  return error?.status === 404 || error?.statusCode === 404 ||
    /account.*not found|not found.*account/i.test(message);
}

async function simulatePayment({ sender, recipient, token_address: tokenAddress, amount }) {
  const contractId = (process.env.CONTRACT_ID || '').trim();
  if (!contractId || !StrKey.isValidContract(contractId)) {
    throw new ApiError('SERVICE_UNAVAILABLE', 'Payment contract configuration is missing or invalid', {
      retryable: false,
    });
  }

  const rpcUrl = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
  const networkPassphrase = process.env.NETWORK_PASSPHRASE || Networks.TESTNET;
  const server = new rpc.Server(rpcUrl);

  let sourceAccount;
  try {
    sourceAccount = await server.getAccount(sender);
  } catch (error) {
    if (isMissingAccountError(error)) {
      return rejectedSimulation({
        category: 'validation',
        code: 'SOURCE_ACCOUNT_NOT_FOUND',
        message: 'The sender account does not exist on the configured network.',
      });
    }
    throw new ApiError('UPSTREAM_ERROR', 'Could not load the sender account for simulation', {
      cause: error,
      retryable: true,
    });
  }

  const contract = new Contract(contractId);
  const transaction = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(contract.call(
      'route_payment',
      new Address(sender).toScVal(),
      new Address(recipient).toScVal(),
      new Address(tokenAddress).toScVal(),
      nativeToScVal(BigInt(amount), { type: 'i128' }),
    ))
    .setTimeout(30)
    .build();

  let simulation;
  try {
    simulation = await server.simulateTransaction(transaction);
  } catch (error) {
    throw new ApiError('UPSTREAM_ERROR', 'Soroban transaction simulation failed', {
      cause: error,
      retryable: true,
    });
  }

  if (!simulation || typeof simulation !== 'object') {
    throw new ApiError('UPSTREAM_ERROR', 'Soroban RPC returned an invalid simulation response', {
      retryable: true,
    });
  }

  if (simulation.error || simulation.result?.error) {
    return rejectedSimulation(classifySimulationFailure(simulation), simulation);
  }

  if (!simulation.result || !simulation.transactionData) {
    throw new ApiError('UPSTREAM_ERROR', 'Soroban RPC returned an incomplete simulation response', {
      retryable: true,
    });
  }

  return {
    status: 'ready',
    function: 'route_payment',
    ...simulationMetadata(simulation),
  };
}

module.exports = {
  classifySimulationFailure,
  simulatePayment,
};
