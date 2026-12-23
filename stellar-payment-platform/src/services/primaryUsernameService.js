'use strict';

async function assignPrimaryUsername(tx, { username, address, memoType, memo }) {
  try {
    return await tx.user.create({
      data: {
        username,
        address,
        isPrimary: true,
        ...(memoType ? { memoType, memo } : {}),
      },
    });
  } catch (error) {
    if (isPrimaryUniqueViolation(error)) {
      const conflict = new Error('This address already has a primary federation username.');
      conflict.statusCode = 409;
      conflict.code = 'CONFLICT';
      throw conflict;
    }
    throw error;
  }
}

function isPrimaryUniqueViolation(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.code === '23505') {
    return /primary/i.test(String(error.constraint || ''));
  }
  if (error.code !== 'P2002') return false;

  const target = Array.isArray(error.meta?.target)
    ? error.meta.target.join(' ')
    : String(error.meta?.target || '');
  return /address|primary/i.test(target);
}

module.exports = {
  assignPrimaryUsername,
  isPrimaryUniqueViolation,
};
