import { useMemo } from "react";

type NetworkKind = "mainnet" | "testnet" | "unknown";

const MAINNET_VALUES = new Set(["mainnet", "main", "public", "production", "prod"]);
const TESTNET_VALUES = new Set([
  "testnet",
  "test",
  "staging",
  "sandbox",
  "dev",
  "development",
  "local",
]);

function readConfiguredNetwork(): string | undefined {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const raw =
    env?.VITE_NETWORK ??
    env?.VITE_STELLAR_NETWORK ??
    env?.VITE_NETWORK_PASSPHRASE ??
    env?.VITE_HORIZON_URL;
  return typeof raw === "string" ? raw.trim() : undefined;
}

function classifyNetwork(raw: string | undefined): NetworkKind {
  if (!raw) return "unknown";
  const normalized = raw.toLowerCase();
  if (MAINNET_VALUES.has(normalized)) return "mainnet";
  if (TESTNET_VALUES.has(normalized)) return "testnet";
  if (normalized.includes("test") || normalized.includes("sandbox")) return "testnet";
  if (normalized.includes("mainnet") || normalized.includes("public")) return "mainnet";
  return "unknown";
}

const NETWORK_CUE: Record<NetworkKind, { label: string; detail: string; className: string }> = {
  mainnet: {
    label: "MAINNET",
    detail: "Live network — real funds",
    className: "network-cue network-cue--mainnet",
  },
  testnet: {
    label: "TESTNET",
    detail: "Test network — no real funds",
    className: "network-cue network-cue--testnet",
  },
  unknown: {
    label: "NETWORK UNKNOWN",
    detail: "Network not configured — verify before sending funds",
    className: "network-cue network-cue--unknown",
  },
};

export function NetworkCue() {
  const kind = useMemo(() => classifyNetwork(readConfiguredNetwork()), []);
  const cue = NETWORK_CUE[kind];

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={`Current network: ${cue.label}. ${cue.detail}`}
      className={cue.className}
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: "0.5rem",
        padding: "0.35rem 0.75rem",
        fontSize: "0.8rem",
        fontWeight: 700,
        letterSpacing: "0.04em",
        textAlign: "center",
        color: kind === "mainnet" ? "#ffffff" : "#1a1a1a",
        backgroundColor:
          kind === "mainnet" ? "#b3261e" : kind === "testnet" ? "#f5c518" : "#e0e0e0",
        borderBottom: "1px solid rgba(0, 0, 0, 0.25)",
      }}
    >
      <span>{cue.label}</span>
      <span aria-hidden="true">·</span>
      <span style={{ fontWeight: 500 }}>{cue.detail}</span>
    </div>
  );
}

export default function App() {
  return (
    <>
      <NetworkCue />
      <main style={{ paddingTop: "2.5rem" }}>
        <h1>Payment Dashboard</h1>
      </main>
    </>
  );
}
