import { createServer, request } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { resolve, extname, sep } from 'node:path'

if (!process.env.R87_PACKAGE_ROOT) throw new Error('R87_PACKAGE_ROOT is required')
const root = resolve(process.env.R87_PACKAGE_ROOT, 'apps/web/dist')
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' }
const server = createServer((req, res) => {
  if (req.url === '/api' || req.url.startsWith('/api/')) {
    const upstream = request({ hostname: '127.0.0.1', port: 7898, path: req.url, method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers)
      response.pipe(res)
    })
    upstream.on('error', () => { res.writeHead(502); res.end('Backend unavailable') })
    req.pipe(upstream)
    return
  }
  let file
  try { file = resolve(root, '.' + decodeURIComponent(new URL(req.url, 'http://localhost').pathname)) }
  catch { res.writeHead(400); res.end(); return }
  if (file !== root && !file.startsWith(root + sep)) { res.writeHead(403); res.end(); return }
  if (!existsSync(file) || !statSync(file).isFile()) file = resolve(root, 'index.html')
  res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' })
  createReadStream(file).pipe(res)
})
server.listen(5198, '127.0.0.1', () => console.log('Serving extracted production assets with same-origin API proxy.'))
process.on('SIGTERM', () => server.close())
