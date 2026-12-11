// npm run smoke-test   (after npm run build)
// Opens the built site in headless Chromium, served by this server with no agents running, so the
// pages must cope with no data. Every page, on a desktop and a phone screen: no script errors and
// nothing wider than the screen. Also checks that the app pages are held behind "coming soon" until
// it opens, and that a preview link opens them. Needs no network and no key.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const DIST = join(import.meta.dirname, '../dist/index.html')
if (!existsSync(DIST)) {
  console.error('build the site first: npm run build')
  process.exit(2)
}

let passed = 0
let failed = 0
function check(label: string, ok: boolean, detail = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` (${detail})` : ''}`)
}

const OPEN = ['/', '/docs', '/safe']
const APP = ['/explore', '/indexes', '/indexes/new', '/pools', '/pool/ratchet', '/agent', '/fleet', '/propamm', '/burn']

const port = await new Promise<number>((resolve) => {
  const s = createServer().listen(0, () => {
    const p = (s.address() as { port: number }).port
    s.close(() => resolve(p))
  })
})
const server = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'index.ts')], {
  env: { ...process.env, PORT: String(port), AGENT_DISABLED: 'true', POOL_FINDER: 'off', ADMIN_TOKEN: '', ANTHROPIC_API_KEY: '', DATA_DIR: mkdtempSync(join(tmpdir(), 'ratchet-smoke-')) },
  stdio: 'ignore',
})
const base = `http://127.0.0.1:${port}/`
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(base).then((r) => r.ok, () => false)) break
    await new Promise((r) => setTimeout(r, 100))
  }
  for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
    // a fresh visitor: the app is open (it opened with the $RATCHET launch)
    const visitor = await browser.newContext({ viewport })
    const v = await visitor.newPage()
    const vErrors: string[] = []
    v.on('pageerror', (e) => vErrors.push(e.message))
    await v.goto(base + '#/explore')
    await v.waitForTimeout(800)
    const gated = /coming soon\./i.test(await v.locator('body').innerText())
    check(`${name}: a visitor sees the app pages (no "coming soon")`, !gated)
    await v.goto(base + '#/')
    await v.waitForTimeout(800)
    check(`${name}: a visitor can read the home page`, /What Ratchet does/i.test(await v.locator('body').innerText()))
    check(`${name}: no script errors for a visitor`, vErrors.length === 0, vErrors.join(' | '))
    await visitor.close()

    // the team's preview link opens every page
    const ctx = await browser.newContext({ viewport })
    const p = await ctx.newPage()
    await p.goto(base + '?preview#/')
    for (const route of [...OPEN, ...APP]) {
      const errors: string[] = []
      const onError = (e: Error) => errors.push(e.message)
      p.on('pageerror', onError)
      await p.goto(base + '#' + route)
      await p.waitForTimeout(1200)
      const text = await p.locator('body').innerText()
      const wide = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
      p.off('pageerror', onError)
      check(`${name} ${route}: renders`, text.trim().length > 100 && !/coming soon\./i.test(text) && !/Page not found/.test(text))
      check(`${name} ${route}: no script errors`, errors.length === 0, errors.join(' | '))
      check(`${name} ${route}: nothing wider than the screen`, !wide)
    }
    await ctx.close()
  }
} finally {
  await browser.close()
  server.kill()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
