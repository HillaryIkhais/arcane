#!/usr/bin/env node
/**
 * shoot.mjs — capture real screenshots of a running app for visual review.
 *
 * Visual QC is not optional: a UI that compiles is not a UI that looks right.
 * This drives the actual page in a real browser, waits for the app's own
 * readiness signal, and writes PNGs that can be inspected.
 *
 * Usage:
 *   node scripts/shoot.mjs <url> <outDir> [--wait <selector>] [--click <selector>]
 *                          [--settle <ms>] [--full] [--width 1600] [--height 900]
 *                          [--mobile]
 *
 * The Playwright install is resolved from the record-verified-demo skill,
 * which is already on this machine.
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import { createRequire } from 'node:module'

const SKILL = '/Users/ikhaisoshuare/.config/opencode/skills/record-verified-demo'
const require = createRequire(path.join(SKILL, 'package.json'))
const { chromium } = require('playwright')

/**
 * The installed Playwright may expect a browser build that is not on this
 * machine. Fall back to any cached Chromium rather than downloading one.
 */
function cachedChromium() {
  const expected = chromium.executablePath()
  if (fsSync.existsSync(expected)) return expected
  const cache = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
  if (!fsSync.existsSync(cache)) return null
  const dirs = fsSync
    .readdirSync(cache)
    .filter((d) => /^chromium-\d+$/.test(d))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
  for (const d of dirs) {
    const p = path.join(
      cache,
      d,
      'chrome-mac-arm64',
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing'
    )
    if (fsSync.existsSync(p)) return p
  }
  return null
}

const args = process.argv.slice(2)
const url = args[0]
const outDir = args[1] || './shots'

if (!url) {
  console.error('usage: shoot.mjs <url> <outDir> [flags]')
  process.exit(2)
}

function flag(name, fallback = null) {
  const i = args.indexOf(`--${name}`)
  if (i === -1) return fallback
  const next = args[i + 1]
  if (next === undefined || next.startsWith('--')) return true
  return next
}
const has = (name) => args.includes(`--${name}`)

const mobile = has('mobile')
const width = Number(flag('width', mobile ? 390 : 1600))
const height = Number(flag('height', mobile ? 844 : 900))
const settle = Number(flag('settle', 2500))
const waitFor = flag('wait', null)
const clickSel = flag('click', null)
const fullPage = has('full')
const name = flag('name', 'shot')

await fs.mkdir(outDir, { recursive: true })

const browser = await chromium.launch(
  cachedChromium() ? { executablePath: cachedChromium() } : {}
)
const context = await browser.newContext({
  viewport: { width, height },
  deviceScaleFactor: 2,
  isMobile: mobile,
  hasTouch: mobile,
})
const page = await context.newPage()

const consoleErrors = []
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text())
})
page.on('pageerror', (e) => consoleErrors.push(`PAGEERROR: ${e.message}`))

await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 })

if (waitFor) {
  await page.waitForSelector(waitFor, { timeout: 30000 })
}

if (clickSel) {
  await page.click(clickSel)
}

// Scroll a section into view before the shot, so a full-page capture can be
// framed on the part that matters.
const scrollSel = flag('scroll', null)
if (scrollSel) {
  await page.evaluate((s) => {
    const el = document.querySelector(s)
    if (el) el.scrollIntoView({ block: 'center' })
  }, scrollSel)
  await page.waitForTimeout(400)
}

await page.waitForTimeout(settle)

const file = path.join(outDir, `${name}.png`)
await page.screenshot({ path: file, fullPage })

// Also capture a tight crop of the element that carries the product, if asked.
const focus = flag('focus', null)
if (focus) {
  const handle = await page.$(focus)
  if (handle) {
    await handle.screenshot({ path: path.join(outDir, `${name}-focus.png`) })
  }
}

// A padded crop around a selector: a region, not an element.
const clipSel = flag('clip', null)
if (clipSel) {
  // Scroll it into view first, then measure: a clip is viewport-relative.
  await page.evaluate((s) => {
    const el = document.querySelector(s)
    if (el) el.scrollIntoView({ block: 'center' })
  }, clipSel)
  await page.waitForTimeout(400)
  const box = await page.evaluate((s) => {
    const el = document.querySelector(s)
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  }, clipSel)
  if (box) {
    const pad = Number(flag('pad', 24))
    const viewport = page.viewportSize()
    const x = Math.max(0, box.x - pad)
    const y = Math.max(0, box.y - pad)
    const width = Math.min(box.width + pad * 2, viewport.width - x)
    const height = Math.min(box.height + pad * 2, viewport.height - y)
    if (width < 4 || height < 4) {
      console.log(`clip region is off-screen: ${clipSel}`)
    } else {
      await page.screenshot({
        path: path.join(outDir, `${name}-clip.png`),
        clip: { x, y, width, height },
      })
    }
  } else {
    console.log(`clip selector not found: ${clipSel}`)
  }
}

console.log(`wrote ${file}`)
if (consoleErrors.length) {
  console.log('--- console errors ---')
  for (const e of consoleErrors.slice(0, 20)) console.log('  ' + e)
} else {
  console.log('no console errors')
}

await browser.close()
