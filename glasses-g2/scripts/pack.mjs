// Packs dist/ into athena.ehpk with the owner's hub in the network whitelist.
//   ATHENA_HUB_URL=https://<hub>.ts.net npm run pack
// app.json keeps a placeholder (the hub's address is the owner's, never committed); the
// packed manifest is written to app.packed.json (gitignored) and passed to `evenhub pack`.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const raw = process.env.ATHENA_HUB_URL
if (!raw) {
  console.error('Set ATHENA_HUB_URL to your Odysseus address, e.g. https://odysseus.<tailnet>.ts.net')
  process.exit(1)
}
let origin
try {
  const u = new URL(raw)
  if (!['https:', 'http:'].includes(u.protocol)) throw new Error('not http(s)')
  origin = u.origin
} catch (e) {
  console.error(`ATHENA_HUB_URL isn't a URL: ${e.message}`)
  process.exit(1)
}
const app = JSON.parse(readFileSync('app.json', 'utf8'))
for (const p of app.permissions) if (p.name === 'network') p.whitelist = [origin]
writeFileSync('app.packed.json', JSON.stringify(app, null, 2) + '\n')
const sdk = JSON.parse(readFileSync('node_modules/@evenrealities/even_hub_sdk/package.json', 'utf8')).version
execFileSync('npx', ['evenhub', 'pack', 'app.packed.json', 'dist', '-o', 'athena.ehpk', '--sdk-ver', sdk], { stdio: 'inherit' })
console.log(`athena.ehpk: network whitelist ${origin}`)
