// From the repository root: node apps/web/tests/fixtures/stockPrepWalkthrough/build.mjs
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { Socket } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { captureOrder } from './capture.mjs'
import { handoffRoles } from './handoff.mjs'
import { captureSnapshots } from './snapshot-capture.mjs'

const dir = dirname(fileURLToPath(import.meta.url))
const web = resolve(dir, '../../..')
const repo = resolve(web, '../..')
const out = resolve(repo, 'artifacts/prep-disposition-18h/demo')
const require = createRequire(resolve(web, 'package.json'))

// Only these three pure functions cross the build boundary. Never import or evaluate the backend module.
export async function ruleSource() {
  const { parseStockPreparationHandoffConfig } = require(resolve(repo, 'plugins/plugin-integration-core/lib/stock-preparation-handoff.cjs'))
  const steps = handoffRoles.map(({ title: _title, ...step }) => step)
  const config = parseStockPreparationHandoffConfig({ stockPreparationHandoff: { tenantId: 'tenant-syn', steps } })
  if (!config.configured || config.steps.length !== steps.length) throw new Error('Unexpected synthetic handoff steps')

  const ts = require('typescript')
  const file = resolve(repo, 'packages/core-backend/src/multitable/stock-preparation-row-handoff.ts')
  const ast = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const functions = ['correctionSteps', 'rights', 'readyToComplete'].map(name => {
    const matches = ast.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name && node.body)
    if (matches.length !== 1) throw new Error('Check handoff rule ' + name)
    return matches[0].getText(ast)
  })
  return ts.transpileModule(functions.join('\n'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
}

async function buildWalkthrough() {
  // This standalone process needs local files and the bundled compiler, never a server or a live transport.
  function offline() { throw new Error('Network disabled during walkthrough build') }
  globalThis.fetch = offline
  Socket.prototype.connect = offline
  const vite = resolve(dirname(require.resolve('vite/package.json')), 'dist/node/index.js')
  const { build, normalizePath } = await import(pathToFileURL(vite))
  const { default: vue } = await import(pathToFileURL(require.resolve('@vitejs/plugin-vue')))
  const entry = 'virtual:walk-entry'
  const order = await captureOrder()
  const snapshots = await captureSnapshots(order)
  const sources = new Map([
    [entry, [
      "import { createApp } from 'vue'",
      'import Walkthrough from ' + JSON.stringify(normalizePath(resolve(dir, 'Walkthrough.vue'))),
      "createApp(Walkthrough).mount('#app')",
    ].join('\n')],
    ['virtual:walk-capture', 'export default ' + JSON.stringify(order)],
    ['virtual:walk-snapshot-api', [
      'import { createSnapshotApi } from ' + JSON.stringify(normalizePath(resolve(dir, 'snapshot-api.mjs'))),
      'export const apiFetch = createSnapshotApi(' + JSON.stringify(snapshots) + ')',
    ].join('\n')],
    ['virtual:handoff-rules', await ruleSource()],
    ['stockPrepBrowserScope', "export const readStockPrepBrowserScope = () => 'synthetic-scope'"],
    ['authPrincipal', [
      "export const getAuthPrincipalKey = () => 'synthetic-pull'",
      "export const readAuthSessionSignature = () => 'synthetic-session'",
      'export const onAuthSessionSwitch = () => () => {}',
      'export const onAuthPrincipalChange = onAuthSessionSwitch',
    ].join('\n')],
    ['useLocale', "import { ref } from 'vue'; export const useLocale = () => ({ locale: ref('zh-CN'), isZh: ref(true) })"],
    ['useAuth', 'export const useAuth = () => ({ getAccessSnapshot: () => ({ roles: [], permissions: [] }) })'],
    // The normal session guard reads browser tenant storage, which has no place in an isolated rehearsal.
    ['useStockPrepSessionGuard', [
      "import { ref, onBeforeUnmount } from 'vue'",
      'export function useStockPrepSessionGuard() {',
      '  const expired = ref(false)',
      '  onBeforeUnmount(() => { expired.value = true })',
      '  return { expired, current: () => !expired.value, guardInteraction: () => {} }',
      '}',
    ].join('\n')],
    ['operatorHomeDirectory', 'export const invalidateStockPreparationOperatorHomeDirectory = () => {}'],
    ['api', "export function apiFetch() { throw new Error('Unexpected API call in offline walkthrough') }"],
  ])
  const result = await build({
    root: dir, configFile: false, envFile: false, publicDir: false, cacheDir: resolve(out, '.cache-walk'),
    css: { postcss: { plugins: [] } },
    define: { 'process.env.NODE_ENV': '"production"' },
    resolve: { alias: [
      { find: /^vue$/, replacement: require.resolve('vue/dist/vue.runtime.esm-bundler.js') },
      { find: '@', replacement: resolve(web, 'src') },
    ] },
    plugins: [
      {
        name: 'offline-walkthrough', enforce: 'pre',
        resolveId(id, importer) {
          if (id.startsWith('virtual:') && sources.has(id)) return '\0' + id
          const name = id.replace(/\.ts$/, '').split('/').at(-1)
          if (/\/utils\/api(?:\.ts)?$/.test(id)) {
            // The private transport may read only the fixture's allowlisted snapshot GETs.
            // The offline API rejects every other route and any request with a body.
            return importer?.endsWith('/stockPreparation/privateRead.ts') ? '\0virtual:walk-snapshot-api' : '\0api'
          }
          if (name !== 'api' && sources.has(name)) return '\0' + name
        },
        load(id) {
          if (id.startsWith('\0') && sources.has(id.slice(1))) return sources.get(id.slice(1))
          if (/\/(?:packages\/core-backend|plugins)\/|\/(?:(?:snapshot-)?capture\.mjs|stockPrepPrivatePlan\.ts|\.env[\w.-]*)$/.test(id)) {
            throw new Error('Server or build-only module in browser graph')
          }
        },
      },
      vue(),
    ],
    build: {
      write: false, cssCodeSplit: false, reportCompressedSize: false, sourcemap: false,
      lib: { entry, name: 'StockPrepWalkthrough', formats: ['iife'] },
      rollupOptions: { input: entry, output: { inlineDynamicImports: true } },
    },
  })
  const files = (Array.isArray(result) ? result[0] : result).output
  const chunks = files.filter(file => file.type === 'chunk')
  const styles = files.filter(file => file.type === 'asset' && file.fileName.endsWith('.css'))
  if (chunks.length !== 1 || !styles.length || files.length !== styles.length + 1 ||
    chunks[0].imports.length || chunks[0].dynamicImports.length) throw new Error('Expected one self-contained bundle')
  const bundled = chunks[0].moduleIds
  if (!bundled.includes('\0virtual:walk-capture') || !bundled.includes('\0virtual:handoff-rules')) {
    throw new Error('Missing order or handoff rules')
  }
  const js = chunks[0].code.replace(/<\/script/gi, '<\\/script')
  const css = styles.map(file => file.source).join('\n')
  const urls = [...css.matchAll(/url\(\s*['"]?([^'")\s]+)/gi)]
  if (!js || !css || /<\/style|@import/i.test(css) || urls.some(([, url]) => !/^(?:data:|#)/i.test(url))) {
    throw new Error('Unexpected stylesheet dependency')
  }
  if (/\b(?:fetch|import)\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|indexedDB|document\.cookie/.test(js)
    || /\b(?:href|src)\s*[:=]\s*['"](?:https?:)?\/\/|SYN-PRIVATE-STATUS|deliverHandoffNotices|stock_prep_row_handoff_items/i.test(js)) {
    throw new Error('Unexpected network, storage or private dependency')
  }
  const html = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; connect-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'; form-action \'none\'">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>同单备料全流程 · MetaSheet</title>',
    '<style>' + css + '</style></head><body><div id="app"></div><script>' + js + '</script></body></html>',
  ].join('\n')
  await mkdir(out, { recursive: true })
  await writeFile(resolve(out, '同单备料全流程.html'), html)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildWalkthrough()
