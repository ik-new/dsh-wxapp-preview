// Applies the frosted-glass fork patch to the vendored wxa-runner host runtime.
// Runs as vendor/package.json "postinstall", so `cd vendor && npm install`
// always ends with the patch in place. Idempotent: skips when already applied.
import { existsSync, readFileSync, appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const toolsDir = dirname(fileURLToPath(import.meta.url))
const hostJs = join(toolsDir, '..', 'vendor', 'node_modules', '@open-wxa', 'wxa-runner-core', 'dist', 'runtime', 'host.js')
const snippetFile = join(toolsDir, 'glass-snippet.js')

if (!existsSync(hostJs)) {
  console.warn('[apply-glass] host.js not found — run `cd vendor && npm install` first; skipping.')
  process.exit(0)
}
const current = readFileSync(hostJs, 'utf8')
if (current.includes('__wxaBridgeInstalled')) {
  // the bridge marker is the newest addition; its presence means the whole
  // snippet (glass + bridge) is already in place
  console.log('[apply-glass] already applied.')
  process.exit(0)
}
const snippet = readFileSync(snippetFile, 'utf8')
appendFileSync(hostJs, `\n${snippet}\n`, 'utf8')
console.log('[apply-glass] frosted-glass patch appended to host.js')
