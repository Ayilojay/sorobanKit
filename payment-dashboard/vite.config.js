import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { visualizer } from 'rollup-plugin-visualizer'
import { VitePWA } from 'vite-plugin-pwa'

// Release manifest (#597). The production build emits a versioned output
// directory plus `release-manifest.json` describing the build so the deploy
// script can validate the artifact and publish it atomically. The manifest
// contains only public build metadata (version, build id, asset path -> hash);
// it never includes environment values, credentials, or signing material.
const RELEASE_MANIFEST_FILENAME = 'release-manifest.json'

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function listFilesRecursive(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const stats = statSync(full)
    if (stats.isDirectory()) {
      out.push(...listFilesRecursive(full))
    } else if (stats.isFile()) {
      out.push(full)
    }
  }
  return out
}

// Emits `release-manifest.json` into the build output directory after the
// bundle has been written. Asset paths are recorded relative to the output
// root with forward slashes so the manifest is portable across platforms.
function releaseManifestPlugin({ version, buildId }) {
  let outDir = 'dist'
  let root = process.cwd()
  return {
    name: 'dashboard-release-manifest',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir
      root = config.root
    },
    closeBundle() {
      const absoluteOutDir = join(root, outDir)
      const assets = {}
      for (const file of listFilesRecursive(absoluteOutDir)) {
        const relPath = relative(absoluteOutDir, file).split(sep).join('/')
        if (relPath === RELEASE_MANIFEST_FILENAME) continue
        assets[relPath] = sha256Hex(readFileSync(file))
      }
      const manifest = {
        version,
        buildId,
        generatedAt: new Date().toISOString(),
        assets,
      }
      const target = join(absoluteOutDir, RELEASE_MANIFEST_FILENAME)
      // Written synchronously so the file is present before the build
      // process exits and the deploy script can validate it.
      // eslint-disable-next-line no-sync
      require('node:fs').writeFileSync(
        target,
        `${JSON.stringify(manifest, null, 2)}\n`,
      )
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')

  // Deployment base path. Defaults to root ('/') so the dashboard can be
  // served from the domain root; set VITE_BASE_PATH (e.g. '/app/') to
  // deploy under a subdirectory without changing any code.
  const base = env.VITE_BASE_PATH || '/'

  // Release identity for the versioned output directory and manifest (#597).
  // `VITE_RELEASE_VERSION` is the operator-supplied release version (e.g. the
  // git tag); `VITE_BUILD_ID` identifies a single build. Both are public
  // metadata and are never derived from secrets.
  const releaseVersion = env.VITE_RELEASE_VERSION || '0.0.0'
  const buildId =
    env.VITE_BUILD_ID ||
    `${releaseVersion}-${new Date().toISOString().replace(/[:.]/g, '-')}`

  // Production builds are written to a versioned directory so a new release
  // never overwrites the assets of the currently served one; the deploy
  // script publishes the directory atomically. Non-production modes keep the
  // default `dist` output so local tooling is unaffected.
  const outDir =
    mode === 'production' ? `dist/releases/${buildId}` : 'dist'
=======

  // Normalise the base path into a start_url that always begins and ends with
  // a slash so the manifest resolves correctly when deployed under a
  // subdirectory (e.g. '/app/' -> '/app/').
  const startUrl = base.endsWith('/') ? base : `${base}/`

  // Read-only offline mode (#449): the service worker caches ONLY eligible,
  // non-secret GET responses. Auth, signing material, and every mutating
  // (POST/PUT/PATCH/DELETE) request are explicitly excluded so financial
  // operations are never queued and signing material is never persisted.
  const OFFLINE_CACHE = 'dashboard-offline-v1'
  const OFFLINE_MAX_AGE_SECONDS = 60 * 60 * 24 // 24h freshness ceiling

  return {
    base,
    plugins: [
      react(),
      // Emit the release manifest alongside the bundle for atomic deploys.
      mode === 'production' &&
        releaseManifestPlugin({ version: releaseVersion, buildId }),
      nodePolyfills({
        // The generated contract bindings (packages/types) import "buffer"
        // directly; resolving it to the real npm package (hoisted by npm)
        // avoids the plugin's alias shim, which does not resolve for files
        // outside the dashboard root.
        exclude: ['buffer'],
      }),
      // Bundle size analysis: `npm run analyze` (vite build --mode analyze)
      // emits dist/stats.html with a treemap of the production bundle.
      mode === 'analyze' &&
        visualizer({
          filename: 'dist/stats.html',
          template: 'treemap',
          gzipSize: true,
          brotliSize: true,
        }),
      // Read-only installable dashboard (#449). The manifest makes the app
      // installable; the Workbox runtime caching allowlist below keeps the
      // offline experience strictly read-only.
      VitePWA({
        registerType: 'autoUpdate',
        // The service worker is only emitted for production builds; dev keeps
        // the plain Vite server so HMR is unaffected.
        devOptions: { enabled: false },
        includeAssets: ['favicon.ico', 'robots.txt', 'sitemap.xml'],
        manifest: {
          name: 'Payment Dashboard',
          short_name: 'Payments',
          description:
            'Read-only payment dashboard available offline for cached, non-secret data.',
          start_url: startUrl,
          scope: base,
          display: 'standalone',
          theme_color: '#0f172a',
          background_color: '#0f172a',
          icons: [
            {
              src: 'pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
            },
            {
              src: 'pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
            },
            {
              src: 'pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          // SPA navigation fallback so deep links resolve from the cached
          // shell while offline.
          navigateFallback: `${startUrl}index.html`,
          // Never fall back for API calls: an offline API request must fail
          // loudly rather than silently return the HTML shell.
          navigateFallbackDenylist: [/^\/api\//],
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          skipWaiting: true,
          runtimeCaching: [
            // Health/status: cheap, non-secret, safe to serve stale.
            {
              urlPattern: ({ url, request }) =>
                request.method === 'GET' &&
                /\/api\/health\/?$/.test(url.pathname),
              handler: 'NetworkFirst',
              options: {
                cacheName: `${OFFLINE_CACHE}-health`,
                networkTimeoutSeconds: 5,
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: OFFLINE_MAX_AGE_SECONDS,
                },
                cacheableResponse: { statuses: [0, 200] },
              },
            },
            // Address/account lookup metadata: non-secret, read-only.
            {
              urlPattern: ({ url, request }) =>
                request.method === 'GET' &&
                /\/api\/lookup(\/|$)/.test(url.pathname),
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: `${OFFLINE_CACHE}-lookup`,
                expiration: {
                  maxEntries: 50,
                  maxAgeSeconds: OFFLINE_MAX_AGE_SECONDS,
                },
                cacheableResponse: { statuses: [0, 200] },
              },
            },
            // Federation metadata: non-secret, read-only.
            {
              urlPattern: ({ url, request }) =>
                request.method === 'GET' &&
                /\/api\/federation(\/|$)/.test(url.pathname),
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: `${OFFLINE_CACHE}-federation`,
                expiration: {
                  maxEntries: 50,
                  maxAgeSeconds: OFFLINE_MAX_AGE_SECONDS,
                },
                cacheableResponse: { statuses: [0, 200] },
              },
            },
            // Static help/FAQ content: non-secret, read-only.
            {
              urlPattern: ({ url, request }) =>
                request.method === 'GET' &&
                /\/faq\.json$/.test(url.pathname),
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: `${OFFLINE_CACHE}-faq`,
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: OFFLINE_MAX_AGE_SECONDS,
                },
                cacheableResponse: { statuses: [0, 200] },
              },
            },
          ],
        },
      }),
    ],
    define: {
      global: 'globalThis',
    },
    build: {
      chunkSizeWarningLimit: 1100,
      // Versioned output directory for production builds (#597).
      outDir,
      // Content-hashed asset filenames so every release gets immutable,
      // cache-busting URLs and the manifest can map path -> hash.
      assetsDir: 'assets',
      rollupOptions: {
        output: {
          entryFileNames: 'assets/[name]-[hash].js',
          chunkFileNames: 'assets/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
        },
      },
      // Per-route JS/asset performance budgets (#450) are enforced by
      // `scripts/check-bundle-budget.mjs`, run after `vite build` in the
      // `build:budget` npm script. The manifest emitted here is the input to
      // that check.
      manifest: true,
      // No `manualChunks` is defined on purpose: the Analytics page (and its
      // charting library) is loaded via React.lazy(() => import(...)), so
      // Rollup's default behaviour emits it as a separate on-demand chunk
      // instead of inlining it into the initial bundle. Forcing all vendor
      // code into one chunk would defeat that split. Verify with
      // `npm run analyze` (dist/stats.html) that the charting library lives in
      // its own chunk.
      // Files in public/ (robots.txt, sitemap.xml, favicons, …) are copied
      // verbatim to the build output root by Vite's default behaviour.
      // The explicit `publicDir` declaration below makes this intent clear and
      // ensures the setting is not accidentally overridden.
    },
    // Explicitly declare the public assets directory so it is obvious which
    // static files (robots.txt, sitemap.xml, …) will be copied to dist/.
    publicDir: 'public',
    // Vitest configuration for the automated WCAG (axe-core) checks.
    // The setup file registers the axe matchers and applies the WCAG 2.1 AA
    // rule set plus the reviewed exceptions allowlist.
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./src/test/setup.js'],
      include: ['src/**/*.{test,spec}.{js,jsx}'],
    },
    server: {
      port: 3000,
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:5000',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, ''),
        },
      },
    },
  };
})
