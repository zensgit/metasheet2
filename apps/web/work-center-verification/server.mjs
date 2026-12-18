import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'

const here = (path) => fileURLToPath(new URL(path, import.meta.url))
const server = await createServer({
  root: here('../'),
  envFile: false,
  configFile: false,
  plugins: [vue()],
  resolve: { alias: { '@': here('../src') } },
  server: {
    host: '127.0.0.1',
    port: 18952,
    strictPort: true,
    hmr: false,
  },
})
await server.listen()
