'use strict';

const DEFAULT_FEDERATION_DOMAIN = 'localhost';

const VALID_MEMO_TYPES = ['text', 'id', 'hash'];
const MEMO_ID_RE = /^\d+$/;
const MEMO_HASH_RE = /^[0-9a-fA-F]{64}$/;

const RESERVED_NAMES = ['admin', 'root', 'support', 'system', 'stellar', 'api', 'help'];

// #613 — an address may carry at most this many federation usernames
// (one primary plus up to four aliases).
const MAX_USERNAMES_PER_ADDRESS = 5;

// #613 — Prisma orderBy that resolves an address to its primary username:
// the row flagged primary wins, with oldest-registered as the tiebreak so
// the result stays stable if no row is flagged (e.g. legacy data).
const PRIMARY_USERNAME_ORDER = [{ isPrimary: 'desc' }, { createdAt: 'asc' }];

function normalizeNameTag(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return '';
  return trimmed.includes('*') ? trimmed : `${trimmed}*${DEFAULT_FEDERATION_DOMAIN}`;
}

function validateMemo(memoType, memo) {
  const isMemoEmpty = memo === undefined || memo === null || memo === '';
  const isTypeEmpty = memoType === undefined || memoType === null || memoType === '';

  if (isTypeEmpty && isMemoEmpty) return null;
  if (!isTypeEmpty && isMemoEmpty) return 'memo is required when memo_type is provided.';
  if (isTypeEmpty && !isMemoEmpty) return 'memo_type is required when memo is provided.';
  if (!VALID_MEMO_TYPES.includes(memoType)) {
    return `memo_type must be one of: ${VALID_MEMO_TYPES.join(', ')}.`;
  }
  if (typeof memo !== 'string') {
    return 'memo must be a string.';
  }
  if (memoType === 'text') {
    // Check if memo contains the replacement character (U+FFFD), which indicates
    // that invalid UTF-8 bytes were decoded by Node.js. We reject these because
    // the original client data was not valid UTF-8 and would cause issues with
    // the Stellar SDK downstream.
    if (memo.includes('\uFFFD')) {
      return 'memo of type text must contain valid UTF-8 characters.';
    }
    // Validate that when encoded as UTF-8, it doesn't exceed 28 bytes
    const byteLength = Buffer.byteLength(memo, 'utf8');
    if (byteLength > 28) {
      return 'memo of type text must not exceed 28 bytes.';
    }
  }
  if (memoType === 'id') {
    if (!MEMO_ID_RE.test(memo) || BigInt(memo) > 18446744073709551615n) {
      return 'memo of type id must be a valid 64-bit unsigned integer.';
    }
  }
  if (memoType === 'hash' && !MEMO_HASH_RE.test(memo)) {
    return 'memo of type hash must be a 64-character hex string (32 bytes).';
  }
  return null;
}

const USER_DATABASE = {
  'client*localhost': 'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
  'lekan*localhost': 'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
};

// #175 — exponential backoff with jitter for webhook retry scheduling.
// Delay for `attempt` (1-based) is base * factor^(attempt-1), capped at `max`,
// then randomised by ±`jitter` (fraction, default 0.1 = ±10%).
const DEFAULT_RETRY_FACTOR = 2;
const DEFAULT_RETRY_JITTER = 0.1;

function exponentialDelay(attempt, base, max, jitter = DEFAULT_RETRY_JITTER, factor = DEFAULT_RETRY_FACTOR) {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
  const safeBase = Number.isFinite(base) && base > 0 ? base : 0;
  const safeMax = Number.isFinite(max) && max > 0 ? max : Infinity;
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : DEFAULT_RETRY_FACTOR;
  const safeJitter = Number.isFinite(jitter) && jitter >= 0 ? jitter : DEFAULT_RETRY_JITTER;

  const raw = safeBase * Math.pow(safeFactor, safeAttempt - 1);
  const capped = Math.min(raw, safeMax);
  const spread = capped * safeJitter;
  const jittered = capped + (Math.random() * 2 - 1) * spread;
  return Math.max(0, Math.round(jittered));
}

const shouldFallbackToLocalRegistry = (error) => {
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = typeof error?.message === 'string' ? error.message : '';
  return (
    code.startsWith('P10') ||
    ['P2021', 'P2023', 'P2028', 'P2001'].includes(code) ||
    /DATABASE_URL|connect|relation|table|timeout/i.test(message)
  );
};

// #378 — shared decimal-safe Stellar amount boundary. All conversions use
// string/BigInt arithmetic so no value ever passes through a JS float.
const STELLAR_DECIMALS = 7;
const STELLAR_SCALE = 10n ** BigInt(STELLAR_DECIMALS);
const STELLAR_MAX_UNITS = 9223372036854775807n; // int64 max
const STELLAR_MIN_UNITS = -9223372036854775808n; // int64 min
const AMOUNT_RE = /^(\d+)(?:\.(\d+))?$/;

class AmountError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AmountError';
    this.code = code;
  }
}

function parseAmount(value, options = {}) {
  const { decimals = STELLAR_DECIMALS, allowNegative = false, allowZero = true } = options;
  if (typeof value !== 'string') {
    throw new AmountError('amount must be a decimal string.', 'AMOUNT_NOT_STRING');
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new AmountError('amount must not be empty.', 'AMOUNT_EMPTY');
  }
  let negative = false;
  let body = trimmed;
  if (body.startsWith('-')) {
    if (!allowNegative) {
      throw new AmountError('amount must not be negative.', 'AMOUNT_NEGATIVE');
    }
    negative = true;
    body = body.slice(1);
  } else if (body.startsWith('+')) {
    throw new AmountError('amount must not use a leading plus sign.', 'AMOUNT_BAD_NOTATION');
  }
  if (/[eE]/.test(body)) {
    throw new AmountError('amount must not use scientific notation.', 'AMOUNT_BAD_NOTATION');
  }
  const match = AMOUNT_RE.exec(body);
  if (!match) {
    throw new AmountError('amount must be a plain decimal string.', 'AMOUNT_BAD_NOTATION');
  }
  const whole = match[1];
  const fraction = match[2] || '';
  if (fraction.length > decimals) {
    throw new AmountError(`amount must not exceed ${decimals} decimal places.`, 'AMOUNT_PRECISION');
  }
  const padded = fraction.padEnd(decimals, '0');
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(padded || '0');
  const signed = negative ? -units : units;
  if (signed > STELLAR_MAX_UNITS || signed < STELLAR_MIN_UNITS) {
    throw new AmountError('amount exceeds the int64 range.', 'AMOUNT_OVERFLOW');
  }
  if (!allowZero && signed === 0n) {
    throw new AmountError('amount must be greater than zero.', 'AMOUNT_ZERO');
  }
  return signed;
}

function formatAmount(units, options = {}) {
  const { decimals = STELLAR_DECIMALS } = options;
  const value = typeof units === 'bigint' ? units : BigInt(units);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const fraction = (abs % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  const body = fraction ? `${whole}.${fraction}` : whole.toString();
  return negative ? `-${body}` : body;
}

function isValidAmount(value, options = {}) {
  try {
    parseAmount(value, options);
    return true;
  } catch (error) {
    if (error instanceof AmountError) return false;
    throw error;
  }
}

function validateAmount(value, options = {}) {
  try {
    parseAmount(value, options);
    return null;
  } catch (error) {
    if (error instanceof AmountError) return error.message;
    throw error;
  }
}

// #642 — trusted proxy configuration. Operators declare which immediate peers
// (reverse proxies / load balancers) may supply client-IP headers. Forwarded
// headers are only honoured when the direct peer matches this list, so a
// client cannot spoof its own address by sending X-Forwarded-For.
const TRUSTED_PROXY_ERROR_PREFIX = 'Invalid trusted proxy configuration';

class TrustedProxyConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TrustedProxyConfigError';
    this.code = 'TRUSTED_PROXY_CONFIG_INVALID';
  }
}

function parseIPv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function parseIPv6ToBigInt(ip) {
  if (typeof ip !== 'string' || !ip.includes(':')) return null;
  // Reject zone identifiers (e.g. fe80::1%eth0) — they are not routable addresses.
  if (ip.includes('%')) return null;
  const doubleColon = ip.indexOf('::');
  if (doubleColon !== -1 && ip.indexOf('::', doubleColon + 2) !== -1) return null;

  let head = ip;
  let tail = '';
  if (doubleColon !== -1) {
    head = ip.slice(0, doubleColon);
    tail = ip.slice(doubleColon + 2);
  }
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];

  // Expand an embedded IPv4 suffix (e.g. ::ffff:192.0.2.1) into two hextets.
  const expand = (parts) => {
    const out = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (part.includes('.')) {
        if (i !== parts.length - 1) return null;
        const v4 = parseIPv4ToInt(part);
        if (v4 === null) return null;
        out.push((v4 >>> 16).toString(16));
        out.push((v4 & 0xffff).toString(16));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
        out.push(part);
      }
    }
    return out;
  };

  const headHextets = expand(headParts);
  const tailHextets = expand(tailParts);
  if (headHextets === null || tailHextets === null) return null;

  let hextets;
  if (doubleColon !== -1) {
    const missing = 8 - (headHextets.length + tailHextets.length);
    if (missing < 1) return null;
    hextets = [...headHextets, ...new Array(missing).fill('0'), ...tailHextets];
  } else {
    if (headHextets.length !== 8) return null;
    hextets = headHextets;
  }

  let value = 0n;
  for (const hextet of hextets) {
    value = (value << 16n) | BigInt(parseInt(hextet, 16));
  }
  return value;
}

function normalizeIpAddress(address) {
  if (typeof address !== 'string') return null;
  let candidate = address.trim();
  if (!candidate) return null;
  // Strip brackets from bracketed IPv6 literals (e.g. "[::1]").
  if (candidate.startsWith('[') && candidate.endsWith(']')) {
    candidate = candidate.slice(1, -1);
  }
  // Strip an optional IPv4-mapped IPv6 prefix so ::ffff:192.0.2.1 matches 192.0.2.1.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(candidate);
  if (mapped) {
    const v4 = parseIPv4ToInt(mapped[1]);
    return v4 === null ? null : { family: 4, value: BigInt(v4) };
  }
  if (candidate.includes(':')) {
    const v6 = parseIPv6ToBigInt(candidate);
    return v6 === null ? null : { family: 6, value: v6 };
  }
  const v4 = parseIPv4ToInt(candidate);
  return v4 === null ? null : { family: 4, value: BigInt(v4) };
}

function parseTrustedProxyEntry(entry) {
  const raw = typeof entry === 'string' ? entry.trim() : '';
  if (!raw) {
    throw new TrustedProxyConfigError(`${TRUSTED_PROXY_ERROR_PREFIX}: empty entry.`);
  }
  const slashIndex = raw.indexOf('/');
  const addressPart = slashIndex === -1 ? raw : raw.slice(0, slashIndex);
  const prefixPart = slashIndex === -1 ? null : raw.slice(slashIndex + 1);

  const address = normalizeIpAddress(addressPart);
  if (!address) {
    throw new TrustedProxyConfigError(
      `${TRUSTED_PROXY_ERROR_PREFIX}: "${raw}" is not a valid IP address or CIDR range.`
    );
  }

  const maxPrefix = address.family === 4 ? 32 : 128;
  let prefixLength = maxPrefix;
  if (prefixPart !== null) {
    if (!/^\d{1,3}$/.test(prefixPart)) {
      throw new TrustedProxyConfigError(
        `${TRUSTED_PROXY_ERROR_PREFIX}: "${raw}" has an invalid prefix length.`
      );
    }
    prefixLength = Number(prefixPart);
    if (prefixLength < 0 || prefixLength > maxPrefix) {
      throw new TrustedProxyConfigError(
        `${TRUSTED_PROXY_ERROR_PREFIX}: "${raw}" prefix length must be between 0 and ${maxPrefix}.`
      );
    }
  }

  const bits = BigInt(maxPrefix);
  const hostBits = bits - BigInt(prefixLength);
  const mask = hostBits === bits ? 0n : ((1n << bits) - 1n) ^ ((1n << hostBits) - 1n);
  return {
    family: address.family,
    prefixLength,
    network: address.value & mask,
    mask,
  };
}

function parseTrustedProxies(input) {
  if (input === undefined || input === null) return [];
  const entries = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',')
      : null;
  if (entries === null) {
    throw new TrustedProxyConfigError(
      `${TRUSTED_PROXY_ERROR_PREFIX}: expected a comma-separated string or an array of IP/CIDR entries.`
    );
  }
  const parsed = [];
  for (const entry of entries) {
    if (typeof entry === 'string' && entry.trim() === '') {
      // Tolerate trailing commas / blank segments in operator config.
      continue;
    }
    parsed.push(parseTrustedProxyEntry(entry));
  }
  return parsed;
}

function isTrustedProxy(address, trustedProxies) {
  const candidate = normalizeIpAddress(address);
  if (!candidate) return false;
  const ranges = Array.isArray(trustedProxies) ? trustedProxies : [];
  for (const range of ranges) {
    if (!range || range.family !== candidate.family) continue;
    if ((candidate.value & range.mask) === range.network) return true;
  }
  return false;
}

function extractForwardedIps(headerValue) {
  if (headerValue === undefined || headerValue === null) return [];
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : String(headerValue);
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

// Resolve the effective client IP. Forwarded headers are only consulted when
// the immediate peer is a trusted proxy; otherwise the peer address is
// returned unchanged. Walking right-to-left skips trusted hops so a client
// cannot prepend a forged address to X-Forwarded-For.
function resolveClientIp(req, trustedProxies) {
  const ranges = Array.isArray(trustedProxies) ? trustedProxies : [];
  const peer = req && (req.socket?.remoteAddress || req.connection?.remoteAddress || req.ip);
  if (!peer) return null;
  if (!isTrustedProxy(peer, ranges)) return peer;

  const headers = (req && req.headers) || {};
  const forwarded = extractForwardedIps(headers['x-forwarded-for']);
  if (forwarded.length > 0) {
    for (let i = forwarded.length - 1; i >= 0; i -= 1) {
      const candidate = forwarded[i];
      if (!normalizeIpAddress(candidate)) continue;
      if (!isTrustedProxy(candidate, ranges)) return candidate;
    }
    // Every hop was trusted — fall back to the left-most valid entry.
    for (const candidate of forwarded) {
      if (normalizeIpAddress(candidate)) return candidate;
    }
  }

  const realIp = extractForwardedIps(headers['x-real-ip'])[0];
  if (realIp && normalizeIpAddress(realIp)) return realIp;

  return peer;
}

module.exports = {
  normalizeNameTag,
  validateMemo,
  RESERVED_NAMES,
  MAX_USERNAMES_PER_ADDRESS,
  PRIMARY_USERNAME_ORDER,
  VALID_MEMO_TYPES,
  USER_DATABASE,
  shouldFallbackToLocalRegistry,
  exponentialDelay,
  DEFAULT_RETRY_FACTOR,
  DEFAULT_RETRY_JITTER,
  STELLAR_DECIMALS,
  STELLAR_MAX_UNITS,
  STELLAR_MIN_UNITS,
  AmountError,
  parseAmount,
  formatAmount,
  isValidAmount,
  validateAmount,
  TrustedProxyConfigError,
  parseTrustedProxies,
  isTrustedProxy,
  resolveClientIp,
};
