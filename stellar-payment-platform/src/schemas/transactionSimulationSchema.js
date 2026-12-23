'use strict';

const { StrKey } = require('@stellar/stellar-sdk');
const { z } = require('zod');

const MAX_I128 = (1n << 127n) - 1n;

const paymentSimulationSchema = z.object({
  sender: z.string().refine(StrKey.isValidEd25519PublicKey, 'sender must be a Stellar account address'),
  recipient: z.string().refine(StrKey.isValidEd25519PublicKey, 'recipient must be a Stellar account address'),
  token_address: z.string().refine(StrKey.isValidContract, 'token_address must be a Stellar contract address'),
  amount: z.string()
    .regex(/^[1-9]\d*$/, 'amount must be a positive integer in stroops')
    .refine(
      (value) => !/^[1-9]\d*$/.test(value) || BigInt(value) <= MAX_I128,
      'amount exceeds the contract integer range',
    ),
}).strict();

module.exports = {
  MAX_I128,
  paymentSimulationSchema,
};
