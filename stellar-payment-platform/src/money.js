'use strict';

const {
  STELLAR_ASSET_PRECISION,
  STELLAR_NETWORK,
  resolveNetwork,
  toUnits,
} = require('./services/stellarService');

const DEFAULT_NETWORK = STELLAR_NETWORK;

function toExactMoney(value, precision = STELLAR_ASSET_PRECISION) {
  return {
    units: toUnits(value, precision),
    precision,
  };
}

module.exports = {
  DEFAULT_NETWORK,
  resolveNetwork,
  toExactMoney,
};
