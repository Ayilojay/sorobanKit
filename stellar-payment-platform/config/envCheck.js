'use strict';

const REQUIRED_ENV_VARS = ['PORT', 'DATABASE_URL'];

for (const key of REQUIRED_ENV_VARS) {
  if (!process.env[key]) {
    if (process.env.NODE_ENV !== 'test') {
      console.error(`[env] Missing required environment variable: ${key}`);
      process.exit(1);
    }
  }
}

// Delegate to the shared canonical/drift-aware validation when available.
// The required-variable startup behavior above is preserved regardless of
// whether the shared module is present, so this remains backwards compatible.
let sharedEnvCheck = null;
try {
  // eslint-disable-next-line global-require
  sharedEnvCheck = require('../../shared/envCheck');
} catch (err) {
  if (err && err.code !== 'MODULE_NOT_FOUND') {
    throw err;
  }
}

if (sharedEnvCheck && typeof sharedEnvCheck.validateEnvironment === 'function') {
  const result = sharedEnvCheck.validateEnvironment({
    env: process.env,
    required: REQUIRED_ENV_VARS,
    target: process.env.DEPLOY_TARGET || 'stellar-payment-platform',
  });

  if (result && result.drift && result.drift.length > 0) {
    for (const item of result.drift) {
      const key = item && item.key ? item.key : 'unknown';
      const message = item && item.message ? item.message : 'configuration drift detected';
      console.warn(`[env] Drift detected for ${key}: ${message}`);
    }
  }

  if (result && result.ok === false && process.env.NODE_ENV !== 'test') {
    const errors = Array.isArray(result.errors) ? result.errors : [];
    for (const error of errors) {
      const key = error && error.key ? error.key : 'unknown';
      const message = error && error.message ? error.message : 'invalid environment configuration';
      console.error(`[env] ${key}: ${message}`);
    }
    process.exit(1);
  }
}

module.exports = {
  REQUIRED_ENV_VARS,
};