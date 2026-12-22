import { useEffect, useState } from 'react';
import NetworkBadge from '../NetworkBadge';
// NOTE: Any charting library used by this page must be imported at module scope
// (not via dynamic import inside the component) so that Rollup hoists it into
// the lazy chunk created by `React.lazy(() => import('./views/AnalyticsPage'))`
// in App.jsx. This file currently renders metrics with plain HTML/CSS only.
import ScrollToTop from '../ScrollToTop';
import MobileNav from './MobileNav';
import Dialog from '../Dialog';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  PartialDataNotice,
} from '../components/StateViews';
import {
  ANALYTICS_MAX_PAGES,
  ANALYTICS_PAGE_LIMIT,
  ANALYTICS_REFRESH_MS,
  ANALYTICS_WINDOW_MS,
  HORIZON_BASE,
  NAV_STORAGE_KEY,
  formatShortAddress,
  useNavState,
  useWalletMenu,
} from './shared';
import {
  addDecimalStrings,
  formatAmount,
  normalizeDecimalString,
} from '../utils/amount';

/**
 * @typedef {Object} AnalyticsMetrics
 * @property {string | null} routingVolume Canonical decimal string (XLM).
 * @property {number | null} avgConfirmation
 * @property {number | null} successRate
 */

/**
 * Token precision applied only at the UI boundary when rendering XLM amounts.
 */
const XLM_DISPLAY_PRECISION = 7;

/**
 * @typedef {Object} AnalyticsPageProps
 * @property {string | null | undefined} [userPublicKey]
 * @property {() => Promise<void> | void} onConnectWallet
 * @property {() => void} onDisconnectWallet
 * @property {() => void} onDashboardClick
 * @property {() => void} onHistoryClick
 * @property {() => void} onHelpClick
 * @property {() => void} onRegisterClick
 * @property {boolean} [canRegister]
 */

/**
 * @param {AnalyticsPageProps} props
 */
function AnalyticsPage({
  userPublicKey,
  onConnectWallet,
  onDisconnectWallet,
  onDashboardClick,
  onHistoryClick,
  onHelpClick,
  onRegisterClick,
  canRegister,
}) {
  const [isNavOpen, setIsNavOpen] = useNavState();
  const [isConnecting, setIsConnecting] = useState(false);
  /** @type {[AnalyticsMetrics, (value: AnalyticsMetrics) => void]} */
  const [analyticsMetrics, setAnalyticsMetrics] = useState({
    routingVolume: null,
    avgConfirmation: null,
    successRate: null,
  });
  /** @type {[string | null, (value: string | null) => void]} */
  const [loadError, setLoadError] = useState(null);
  /** @type {[string[], (value: string[]) => void]} */
  const [partialErrors, setPartialErrors] = useState([]);
  const [retryCount, setRetryCount] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [isDisconnectDialogOpen, setIsDisconnectDialogOpen] = useState(false);
  const [isOffline, setIsOffline] = useState(
    typeof navigator !== "undefined" && navigator.onLine === false,
  );
  /** @type {[number | null, (value: number | null) => void]} */
  const [cachedAt, setCachedAt] = useState(null);
  const {
    menuRef,
    isOpen: isWalletMenuOpen,
    setIsOpen: setIsWalletMenuOpen,
  } = useWalletMenu();
  const closeNav = () => {
    sessionStorage.setItem(NAV_STORAGE_KEY, "false");
    setIsNavOpen(false);
  };
  const handleNav = (action) => {
    sessionStorage.setItem(NAV_STORAGE_KEY, "false");
    setIsNavOpen(false);
    action();
  };

  const handleConnect = async () => {
    setIsConnecting(true);
    try {
      await onConnectWallet();
    } finally {
      setIsConnecting(false);
    }
  };

  useEffect(() => {
    if (typeof window === "undefined") {
      return undefined;
    }

    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  useEffect(() => {
    let isActive = true;
    /** @type {AbortController | null} */
    let currentController = null;

    /**
     * @param {string} url
     * @param {AbortSignal} signal
     * @returns {Promise<any>}
     */
    const fetchHorizon = async (url, signal) => {
      const response = await fetch(url, { signal, cache: "no-store" });
      if (!response.ok) {
        throw new Error(`Horizon error (${response.status}).`);
      }

      return response.json();
    };

    /**
     * @param {number} sinceMs
     * @param {AbortSignal} signal
     * @returns {Promise<string | null>}
     */
    const loadRoutingVolume = async (sinceMs, signal) => {
      /** @type {string | undefined} */
      let url = `${HORIZON_BASE}/payments?order=desc&limit=${ANALYTICS_PAGE_LIMIT}`;
      let pages = 0;
      /** @type {string} */
      let total = "0";

      while (url && pages < ANALYTICS_MAX_PAGES) {
        const data = await fetchHorizon(url, signal);
        const records = data?._embedded?.records ?? [];
        if (records.length === 0) {
          break;
        }

        let reachedWindowEnd = false;
        for (const record of records) {
          const createdAt = Date.parse(record.created_at);
          if (!Number.isFinite(createdAt) || createdAt < sinceMs) {
            reachedWindowEnd = true;
            break;
          }

          if (record.asset_type === "native" && record.amount) {
            const amount = normalizeDecimalString(record.amount);
            if (amount !== null) {
              total = addDecimalStrings(total, amount);
            }
          }
        }

        if (reachedWindowEnd) {
          break;
        }

        url = data?._links?.next?.href;
        pages += 1;
      }

      return total;
    };

    /**
     * @param {number} sinceMs
     * @param {AbortSignal} signal
     * @returns {Promise<number | null>}
     */
    const loadSuccessRate = async (sinceMs, signal) => {
      /** @type {string | undefined} */
      let url = `${HORIZON_BASE}/transactions?order=desc&limit=${ANALYTICS_PAGE_LIMIT}`;
      let pages = 0;
      let total = 0;
      let successCount = 0;

      while (url && pages < ANALYTICS_MAX_PAGES) {
        const data = await fetchHorizon(url, signal);
        const records = data?._embedded?.records ?? [];
        if (records.length === 0) {
          break;
        }

        let reachedWindowEnd = false;
        for (const record of records) {
          const createdAt = Date.parse(record.created_at);
          if (!Number.isFinite(createdAt) || createdAt < sinceMs) {
            reachedWindowEnd = true;
            break;
          }

          total += 1;
          if (record.successful) {
            successCount += 1;
          }
        }

        if (reachedWindowEnd) {
          break;
        }

        url = data?._links?.next?.href;
        pages += 1;
      }

      if (total === 0) {
        return null;
      }

      return (successCount / total) * 100;
    };

    /**
     * @param {number} sinceMs
     * @param {AbortSignal} signal
     * @returns {Promise<number | null>}
     */
    const loadAvgConfirmation = async (sinceMs, signal) => {
      /** @type {string | undefined} */
      let url = `${HORIZON_BASE}/ledgers?order=desc&limit=${ANALYTICS_PAGE_LIMIT}`;
      let pages = 0;
      /** @type {number | null} */
      let previousClosedAt = null;
      let totalDelta = 0;
      let deltaCount = 0;

      while (url && pages < ANALYTICS_MAX_PAGES) {
        const data = await fetchHorizon(url, signal);
        const records = data?._embedded?.records ?? [];
        if (records.length === 0) {
          break;
        }

        let reachedWindowEnd = false;
        for (const record of records) {
          const closedAt = Date.parse(record.closed_at);
          if (!Number.isFinite(closedAt) || closedAt < sinceMs) {
            reachedWindowEnd = true;
            break;
          }

          if (previousClosedAt !== null) {
            const deltaSeconds = (previousClosedAt - closedAt) / 1000;
            if (deltaSeconds > 0) {
              totalDelta += deltaSeconds;
              deltaCount += 1;
            }
          }

          previousClosedAt = closedAt;
        }

        if (reachedWindowEnd) {
          break;
        }

        url = data?._links?.next?.href;
        pages += 1;
      }

      if (deltaCount === 0) {
        return null;
      }

      return totalDelta / deltaCount;
    };

    /**
     * @param {() => Promise<number | null>} loader
     * @param {string} label
     * @returns {Promise<{ value: number | null, error: string | null }>}
     */
    const settleMetric = async (loader, label) => {
      try {
        return { value: await loader(), error: null };
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          throw error;
        }

        return {
          value: null,
          error:
            error instanceof Error && error.message
              ? `${label}: ${error.message}`
              : `${label}: failed to load.`,
        };
      }
    };

    const loadMetrics = async () => {
      if (currentController) {
        currentController.abort();
      }

      const controller = new AbortController();
      currentController = controller;
      const sinceMs = Date.now() - ANALYTICS_WINDOW_MS;

      setIsLoading(true);

      try {
        const [routingVolume, avgConfirmation, successRate] = await Promise.all(
          [
            settleMetric(
              () => loadRoutingVolume(sinceMs, controller.signal),
              "Flow volume",
            ),
            settleMetric(
              () => loadAvgConfirmation(sinceMs, controller.signal),
              "Avg confirmation",
            ),
            settleMetric(
              () => loadSuccessRate(sinceMs, controller.signal),
              "Routing reliability",
            ),
          ],
        );

        if (!isActive) {
          return;
        }

        const failures = [routingVolume, avgConfirmation, successRate]
          .map((result) => result.error)
          .filter((message) => Boolean(message));

        setAnalyticsMetrics({
          routingVolume: routingVolume.value,
          avgConfirmation: avgConfirmation.value,
          successRate: successRate.value,
        });
        setLoadError(null);
        setCachedAt(null);
      } catch (error) {
        if (
          !isActive ||
          (error instanceof Error && error.name === "AbortError")
        ) {
          return;
        }

        setAnalyticsMetrics({
          routingVolume: null,
          avgConfirmation: null,
          successRate: null,
        });
        setCachedAt(null);
        setLoadError(
          error instanceof Error && error.message
            ? error.message
            : "Failed to load analytics.",
        );
      } finally {
        if (isActive) {
          setIsLoading(false);
        }
        if (currentController === controller) {
          currentController = null;
        }
      }
    };

    loadMetrics();
    const intervalId = setInterval(loadMetrics, ANALYTICS_REFRESH_MS);

    return () => {
      isActive = false;
      if (currentController) {
        currentController.abort();
      }
      clearInterval(intervalId);
    };
  }, [retryCount]);

  /**
   * @param {number} value
   * @param {Intl.NumberFormatOptions} [options]
   * @returns {string}
   */
  const formatNumber = (value, options = {}) =>
    new Intl.NumberFormat("en-US", options).format(value);

  const fallbackValue = "--";
  const routingVolumeValue =
    analyticsMetrics.routingVolume === null
      ? fallbackValue
      : formatAmount(analyticsMetrics.routingVolume, {
          precision: XLM_DISPLAY_PRECISION,
          maximumFractionDigits: 2,
        });
  const avgConfirmationValue =
    analyticsMetrics.avgConfirmation === null
      ? fallbackValue
      : analyticsMetrics.avgConfirmation.toFixed(2);
  const successRateValue =
    analyticsMetrics.successRate === null
      ? fallbackValue
      : analyticsMetrics.successRate.toFixed(1);
  const hasAnyMetric =
    analyticsMetrics.routingVolume !== null ||
    analyticsMetrics.avgConfirmation !== null ||
    analyticsMetrics.successRate !== null;
  const isEmptyResult = !isLoading && !loadError && !hasAnyMetric;
  const retryAnalytics = () => {
    setIsLoading(true);
    setRetryCount((count) => count + 1);
  };

  /**
   * Text alternatives for the analytics charts. Each summary is derived from
   * the same metric values rendered in the cards so screen-reader users get
   * an equivalent description without relying on visual charts.
   */
  const chartAlternatives = [
    {
      id: "volume",
      testId: "analytics-metric-volume",
      title: "Flow volume",
      badge: "Last 1h",
      value: routingVolumeValue,
      unit: "XLM",
      summary:
        analyticsMetrics.routingVolume === null
          ? "Flow volume is unavailable for the last hour."
          : `Flow volume over the last hour was ${routingVolumeValue} XLM.`,
      tableCaption: "Flow volume (XLM) over the last hour",
      tableHeaders: ["Metric", "Window", "Value"],
      tableRows: [
        [
          "Flow volume",
          "Last 1h",
          analyticsMetrics.routingVolume === null
            ? "Unavailable"
            : `${routingVolumeValue} XLM`,
        ],
      ],
    },
    {
      id: "confirmation",
      testId: "analytics-metric-confirmation",
      title: "Avg confirmation",
      badge: "Network",
      value: avgConfirmationValue,
      unit: "sec",
      summary:
        analyticsMetrics.avgConfirmation === null
          ? "Average confirmation time is unavailable."
          : `Average confirmation time was ${avgConfirmationValue} seconds.`,
      tableCaption: "Average confirmation time (seconds)",
      tableHeaders: ["Metric", "Scope", "Value"],
      tableRows: [
        [
          "Avg confirmation",
          "Network",
          analyticsMetrics.avgConfirmation === null
            ? "Unavailable"
            : `${avgConfirmationValue} sec`,
        ],
      ],
    },
    {
      id: "success-rate",
      testId: "analytics-metric-success-rate",
      title: "Routing reliability",
      badge: "Last 1h",
      value: successRateValue,
      unit: "percent",
      summary:
        analyticsMetrics.successRate === null
          ? "Routing reliability is unavailable for the last hour."
          : `Routing reliability over the last hour was ${successRateValue} percent.`,
      tableCaption: "Routing reliability (percent) over the last hour",
      tableHeaders: ["Metric", "Window", "Value"],
      tableRows: [
        [
          "Routing reliability",
          "Last 1h",
          analyticsMetrics.successRate === null
            ? "Unavailable"
            : `${successRateValue} percent`,
        ],
      ],
    },
  ];

  const freshnessLabel =
    cachedAt === null
      ? null
      : `Cached ${new Date(cachedAt).toLocaleTimeString("en-US", {
          hour: "2-digit",
          minute: "2-digit",
        })}`;

  return (
    <div className={`dashboard ${isNavOpen ? "nav-open" : ""}`}>
      <button
        type="button"
        className={`sidebar-scrim ${isNavOpen ? "is-open" : ""}`}
        onClick={() => setIsNavOpen(false)}
        aria-label="Close navigation"
      />
      <aside className={`sidebar ${isNavOpen ? "is-open" : ""}`}>
        <div className="brand">
          <div className="brand-mark">S</div>
          <h1>Stellar Pay</h1>
        </div>
        <div className="nav">
          <button type="button" onClick={() => handleNav(onDashboardClick)}>
            Dashboard
          </button>
          <button type="button" onClick={() => handleNav(onHistoryClick)}>
            History
          </button>
          <button type="button" aria-current="page" onClick={closeNav}>
            Analytics
          </button>
          <button type="button" onClick={() => handleNav(onHelpClick)}>
            Help
          </button>
          {canRegister && (
            <button type="button" onClick={() => handleNav(onRegisterClick)}>
              Registration
            </button>
          )}
        </div>
        <div className="sidebar-card">
          <h3>Signal</h3>
          <p>Routing data is refreshed every 15 minutes.</p>
        </div>
        <div className="sidebar-card">
          <h3>Exports</h3>
          <p>Download detailed reports from the analytics console.</p>
        </div>
        {userPublicKey && (
          <button
            type="button"
            className="disconnect-button"
            onClick={() => setIsDisconnectDialogOpen(true)}
          >
            Disconnect wallet
          </button>
        )}
      </aside>

      <main className="main">
        <section className="topbar reveal">
          <button
            type="button"
            className="hamburger"
            onClick={() => setIsNavOpen((prev) => !prev)}
            aria-label="Toggle navigation"
            aria-expanded={isNavOpen}
          >
            <span />
            <span />
            <span />
          </button>
          <div>
            <h2 className="headline">Insights & Integrity</h2>
            <p className="subtle">
              Verified proof of every route, settlement speed, and platform
              success.
            </p>
          </div>
          <div className="topbar-actions">
            <NetworkBadge />
            <div className="wallet-menu" ref={menuRef}>
              <button
                type="button"
                className="connect-pill"
                onClick={() => {
                  if (userPublicKey) {
                    setIsWalletMenuOpen((prev) => !prev);
                  } else {
                    handleConnect();
                  }
                }}
                disabled={isConnecting}
                aria-expanded={isWalletMenuOpen}
              >
                {userPublicKey
                  ? `Connected: ${formatShortAddress(userPublicKey)}`
                  : isConnecting
                    ? "Connecting..."
                    : "Connect wallet"}
              </button>
              {userPublicKey && isWalletMenuOpen && (
                <div className="wallet-dropdown">
                  <button
                    type="button"
                    onClick={() => {
                      setIsWalletMenuOpen(false);
                      setIsDisconnectDialogOpen(true);
                    }}
                  >
                    Disconnect wallet
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>

        {freshnessLabel && (
          <section
            className="card reveal"
            data-testid="analytics-freshness"
            aria-live="polite"
          >
            <p className="subtle">{freshnessLabel}</p>
          </section>
        )}

        {isLoading && !loadError && (
          <section
            className="card reveal"
            data-testid="analytics-loading"
            role="status"
            aria-live="polite"
          >
            <p className="subtle">
              Loading analytics charts and data tables…
            </p>
          </section>
        )}

        {loadError && (
          <section
            className="card reveal"
            role="alert"
            data-testid="analytics-error"
          >
            <p className="field-error">
              Unable to load analytics charts: {loadError}
            </p>
            <button
              type="button"
              className="connect-pill"
              data-testid="analytics-retry"
              onClick={retryAnalytics}
              disabled={isOffline}
              title={isOffline ? "Reconnect to retry" : undefined}
            >
              Retry
            </button>
          </section>
        )}

        {!loadError && !isEmptyResult && (
          <section className="grid columns-3">
            {chartAlternatives.map((chart) => (
              <div
                key={chart.id}
                className="card reveal"
                data-testid={chart.testId}
                role="figure"
                aria-label={`${chart.title} chart`}
                aria-describedby={`${chart.testId}-summary`}
              >
                <div className="card-header">
                  <h2>{chart.title}</h2>
                  <span className="badge">{chart.badge}</span>
                </div>
                <div className="metric" aria-hidden="true">
                  {chart.value} <span>{chart.unit}</span>
                </div>
                <p
                  id={`${chart.testId}-summary`}
                  className="subtle"
                  data-testid={`${chart.testId}-summary`}
                >
                  {chart.summary}
                </p>
                <details
                  className="chart-data-table"
                  data-testid={`${chart.testId}-table`}
                >
                  <summary>View data table</summary>
                  <table>
                    <caption>{chart.tableCaption}</caption>
                    <thead>
                      <tr>
                        {chart.tableHeaders.map((header) => (
                          <th key={header} scope="col">
                            {header}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {chart.tableRows.map((row, rowIndex) => (
                        <tr key={rowIndex}>
                          {row.map((cell, cellIndex) => (
                            <td key={cellIndex}>{cell}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              </div>
            ))}
          </section>
        )}

        {isEmptyResult && (
          <section
            className="card reveal"
            data-testid="analytics-empty"
            role="status"
            aria-live="polite"
          >
            <p className="subtle">
              No analytics data is available for the last hour. Charts and
              data tables will appear once activity is recorded.
            </p>
          </section>
        )}
      </main>
      <MobileNav
        active="analytics"
        onDashboardClick={() => handleNav(onDashboardClick)}
        onHistoryClick={() => handleNav(onHistoryClick)}
        onAnalyticsClick={closeNav}
        onHelpClick={() => handleNav(onHelpClick)}
        onRegisterClick={() => handleNav(onRegisterClick)}
        canRegister={canRegister}
      />
      <Dialog
        open={isDisconnectDialogOpen}
        title="Disconnect wallet"
        description="You will need to reconnect your wallet to continue using Stellar Pay."
        confirmLabel="Disconnect"
        cancelLabel="Cancel"
        onConfirm={() => {
          setIsDisconnectDialogOpen(false);
          onDisconnectWallet();
        }}
        onCancel={() => setIsDisconnectDialogOpen(false)}
      />
      <ScrollToTop />
    </div>
  );
}

export default AnalyticsPage;