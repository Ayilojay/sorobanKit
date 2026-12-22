import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

export const THEME_STORAGE_KEY = 'theme';
export const THEMES = ['light', 'dark', 'system'];

const DARK_QUERY = '(prefers-color-scheme: dark)';
const THEME_COLOR = {
  light: '#ffffff',
  dark: '#0b0f14',
};

/*
 * Color-vision-safe status palette.
 *
 * Status is never communicated by color alone: every token pairs a text
 * `label` with a non-color `icon` glyph so the state remains legible for
 * users with any form of color-vision deficiency (deuteranopia, protanopia,
 * tritanopia, achromatopsia) and for screen readers.
 *
 * Hue choices avoid the red/green confusion axis where possible:
 *   - success: teal/blue-green (distinct from the amber pending hue)
 *   - pending: amber/orange (high luminance contrast against both themes)
 *   - failed:  magenta-leaning red (separable from amber under tritanopia)
 *   - unknown: neutral slate (no hue signal, relies on label + icon)
 *
 * Each `color`/`background`/`border` triple is tuned for WCAG AA contrast
 * (>= 4.5:1 for text) against the corresponding theme surface:
 *   - light theme surfaces are near-white (#ffffff / #f8fafc)
 *   - dark theme surfaces are near-black (#0b0f14 / #111827)
 * The `dark` sub-object overrides the light values when the resolved theme
 * is dark. Consumers should read tokens through `getStatusToken` so that
 * arbitrary or unknown status strings always resolve to a styled token.
 */
export const STATUS_TOKENS = Object.freeze({
  success: Object.freeze({
    label: 'Success',
    icon: '\u2713', // check mark
    color: '#0f5132',
    background: '#d1fae5',
    border: '#0f766e',
    dark: Object.freeze({
      color: '#a7f3d0',
      background: '#064e3b',
      border: '#34d399',
    }),
  }),
  pending: Object.freeze({
    label: 'Pending',
    icon: '\u25F4', // half-filled circle
    color: '#7c4a03',
    background: '#fef3c7',
    border: '#b45309',
    dark: Object.freeze({
      color: '#fde68a',
      background: '#78350f',
      border: '#f59e0b',
    }),
  }),
  failed: Object.freeze({
    label: 'Failed',
    icon: '\u2715', // multiplication x
    color: '#7f1d4d',
    background: '#fce7f3',
    border: '#be185d',
    dark: Object.freeze({
      color: '#fbcfe8',
      background: '#831843',
      border: '#f472b6',
    }),
  }),
  unknown: Object.freeze({
    label: 'Unknown',
    icon: '\u25CB', // empty circle
    color: '#334155',
    background: '#e2e8f0',
    border: '#64748b',
    dark: Object.freeze({
      color: '#cbd5e1',
      background: '#1e293b',
      border: '#94a3b8',
    }),
  }),
});

const STATUS_ALIASES = Object.freeze({
  succeeded: 'success',
  successful: 'success',
  complete: 'success',
  completed: 'success',
  paid: 'success',
  ok: 'success',
  processing: 'pending',
  in_progress: 'pending',
  'in-progress': 'pending',
  awaiting: 'pending',
  queued: 'pending',
  error: 'failed',
  errored: 'failed',
  failure: 'failed',
  declined: 'failed',
  rejected: 'failed',
  cancelled: 'failed',
  canceled: 'failed',
});

/**
 * Normalize an arbitrary status string to a known status token.
 * Unknown, empty, or non-string values resolve to the `unknown` token so
 * callers never render an unstyled or color-only status.
 *
 * @param {string} status
 * @returns {typeof STATUS_TOKENS[keyof typeof STATUS_TOKENS]}
 */
export function getStatusToken(status) {
  if (typeof status !== 'string') return STATUS_TOKENS.unknown;
  const normalized = status.trim().toLowerCase();
  if (!normalized) return STATUS_TOKENS.unknown;
  if (Object.prototype.hasOwnProperty.call(STATUS_TOKENS, normalized)) {
    return STATUS_TOKENS[normalized];
  }
  const alias = STATUS_ALIASES[normalized];
  if (alias && Object.prototype.hasOwnProperty.call(STATUS_TOKENS, alias)) {
    return STATUS_TOKENS[alias];
  }
  return STATUS_TOKENS.unknown;
}

function getStorage() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch (err) {
    return null;
  }
}

function getMatchMedia() {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return null;
    }
    return window.matchMedia(DARK_QUERY);
  } catch (err) {
    return null;
  }
}

export function getSystemTheme() {
  const mql = getMatchMedia();
  if (!mql) return 'light';
  return mql.matches ? 'dark' : 'light';
}

export function readStoredTheme() {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const value = storage.getItem(THEME_STORAGE_KEY);
    if (value && THEMES.includes(value)) return value;
    return null;
  } catch (err) {
    return null;
  }
}

export function resolveInitialTheme(storedChoice) {
  const choice = storedChoice === undefined ? readStoredTheme() : storedChoice;
  if (choice === 'light' || choice === 'dark') return choice;
  return getSystemTheme();
}

export function applyTheme(theme) {
  const resolved = theme === 'dark' || theme === 'light' ? theme : resolveInitialTheme(theme);
  if (typeof document === 'undefined') return resolved;

  const root = document.documentElement;
  if (root) {
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
  }

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const color = THEME_COLOR[resolved];
    if (color) meta.setAttribute('content', color);
  }

  return resolved;
}

const ThemeContext = createContext(null);

export function ThemeProvider({ children, initialChoice }) {
  const [choice, setChoiceState] = useState(() => {
    if (initialChoice !== undefined) return initialChoice;
    const stored = readStoredTheme();
    return stored || 'system';
  });

  const [systemTheme, setSystemTheme] = useState(() => getSystemTheme());

  const resolved = choice === 'system' ? systemTheme : choice;

  // Apply theme whenever the resolved value changes.
  useEffect(() => {
    applyTheme(resolved);
  }, [resolved]);

  // Listen for live system preference changes.
  useEffect(() => {
    const mql = getMatchMedia();
    if (!mql) return undefined;

    const handleChange = (event) => {
      setSystemTheme(event.matches ? 'dark' : 'light');
    };

    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleChange);
      return () => mql.removeEventListener('change', handleChange);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(handleChange);
      return () => mql.removeListener(handleChange);
    }
    return undefined;
  }, []);

  const setChoice = useCallback((next) => {
    const value = THEMES.includes(next) ? next : 'system';
    setChoiceState(value);
    const storage = getStorage();
    if (storage) {
      try {
        if (value === 'system') {
          storage.removeItem(THEME_STORAGE_KEY);
        } else {
          storage.setItem(THEME_STORAGE_KEY, value);
        }
      } catch (err) {
        // Ignore storage failures (private mode, quota, etc.).
      }
    }
  }, []);

  const toggle = useCallback(() => {
    setChoiceState((prev) => {
      const currentResolved = prev === 'system' ? getSystemTheme() : prev;
      const next = currentResolved === 'dark' ? 'light' : 'dark';
      const storage = getStorage();
      if (storage) {
        try {
          storage.setItem(THEME_STORAGE_KEY, next);
        } catch (err) {
          // Ignore storage failures.
        }
      }
      return next;
    });
  }, []);

  const value = useMemo(
    () => ({
      choice,
      resolved,
      systemTheme,
      setChoice,
      toggle,
    }),
    [choice, resolved, systemTheme, setChoice, toggle],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return ctx;
}

export function ThemeToggle({ className, ...rest }) {
  const { resolved, toggle } = useTheme();
  const isDark = resolved === 'dark';
  const label = isDark ? 'Switch to light theme' : 'Switch to dark theme';

  return (
    <button
      type="button"
      className={className}
      onClick={toggle}
      aria-label={label}
      aria-pressed={isDark}
      title={label}
      data-theme-toggle=""
      {...rest}
    >
      <span aria-hidden="true">{isDark ? '\u2600\uFE0F' : '\u{1F319}'}</span>
    </button>
  );
}

export default ThemeProvider;