const STELLAR_NETWORK = (import.meta.env.VITE_STELLAR_NETWORK || '').toLowerCase()

function inferNetwork() {
  const explicit = (import.meta.env.VITE_NETWORK || '').toLowerCase()
  if (explicit === 'mainnet' || explicit === 'public') return 'mainnet'
  if (explicit === 'testnet') return 'testnet'

  const apiBase = (import.meta.env.VITE_API_BASE || '').toLowerCase()
  if (apiBase.includes('mainnet') || apiBase.includes('public')) return 'mainnet'
  if (apiBase.includes('testnet')) return 'testnet'

  return 'testnet'
}

function resolveNetwork() {
  if (STELLAR_NETWORK === 'mainnet' || STELLAR_NETWORK === 'testnet') {
    return STELLAR_NETWORK
  }

  if (STELLAR_NETWORK) {
    console.warn(
      `[NetworkBadge] Unrecognized VITE_STELLAR_NETWORK value "${STELLAR_NETWORK}". ` +
        'Expected "testnet" or "mainnet". Falling back to inference.'
    )
  } else {
    console.warn(
      '[NetworkBadge] VITE_STELLAR_NETWORK is not set. ' +
        'Inferring network label from VITE_NETWORK/VITE_API_BASE. ' +
        'Set VITE_STELLAR_NETWORK to "testnet" or "mainnet" to avoid mislabeling.'
    )
  }

  return inferNetwork()
}

const NETWORK = resolveNetwork()
const isMainnet = NETWORK === 'mainnet'

// Centralized, color-vision-safe status tokens. Each status pairs a distinct
// hue with a distinct icon shape and text label so state is never conveyed by
// color alone (WCAG 1.4.1). Keep these in sync with the theme's status palette.
const STATUS_TOKENS = {
  mainnet: {
    label: 'Mainnet',
    backgroundColor: '#D1FAE5',
    color: '#065F46',
    borderColor: '#6EE7B7',
    iconColor: '#059669',
  },
  testnet: {
    label: 'Testnet',
    backgroundColor: '#FEF3C7',
    color: '#92400E',
    borderColor: '#FCD34D',
    iconColor: '#D97706',
  },
}

function StatusIcon({ status, color }) {
  if (status === 'mainnet') {
    // Shield/check glyph: distinct shape from the testnet warning triangle.
    return (
      <svg
        width="12"
        height="12"
        viewBox="0 0 12 12"
        fill="none"
        style={{ flexShrink: 0 }}
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M6 1L10.5 2.75V6C10.5 8.5 8.5 10.25 6 11C3.5 10.25 1.5 8.5 1.5 6V2.75L6 1Z"
          fill={color}
        />
        <path
          d="M4.1 6.1L5.4 7.4L8 4.8"
          stroke="#FFFFFF"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }

  // Warning triangle glyph for testnet.
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      style={{ flexShrink: 0 }}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M6 1.25L11 10.25H1L6 1.25Z" fill={color} />
      <path
        d="M6 4.5V7"
        stroke="#FFFFFF"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      <circle cx="6" cy="8.75" r="0.7" fill="#FFFFFF" />
    </svg>
  )
}

export default function NetworkBadge() {
  const status = isMainnet ? 'mainnet' : 'testnet'
  const token = STATUS_TOKENS[status]

  return (
    <span
      className="network-badge"
      data-status={status}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '4px 10px',
        borderRadius: '9999px',
        fontSize: '12px',
        fontWeight: 600,
        letterSpacing: '0.03em',
        backgroundColor: token.backgroundColor,
        color: token.color,
        border: `1px solid ${token.borderColor}`,
      }}
      aria-label={`Network: ${token.label}`}
    >
      <StatusIcon status={status} color={token.iconColor} />
      {token.label}
    </span>
  )
}