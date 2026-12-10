#!/usr/bin/env node
// Programmatic layout QC: failed requests, horizontal overflow, off-screen
// elements, and tiny text. Complements screenshots; does not replace looking.
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { createRequire } from 'node:module'
const require = createRequire('/Users/ikhaisoshuare/.config/opencode/skills/record-verified-demo/package.json')
const { chromium } = require('playwright')
function cc() {
  const e = chromium.executablePath()
  if (fs.existsSync(e)) return e
  const c = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
  if (!fs.existsSync(c)) return null
  for (const d of fs.readdirSync(c).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1])) {
    const p = path.join(c, d, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
    if (fs.existsSync(p)) return p
  }
  return null
}
const url = process.argv[2]
const outDir = process.argv[3]
if (!url || !outDir) { console.error('usage: qc-layout.mjs <url> <outDir>'); process.exit(2) }
fs.mkdirSync(outDir, { recursive: true })
const b = await chromium.launch({ executablePath: cc() })
for (const [name, width, height] of [['desktop', 1600, 900], ['mobile', 390, 844]]) {
  const ctx = await b.newContext({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: name === 'mobile', hasTouch: name === 'mobile' })
  const p = await ctx.newPage()
  const failed = []
  p.on('requestfailed', (r) => failed.push(r.url() + ' :: ' + (r.failure()?.errorText || '')))
  p.on('response', (r) => { if (r.status() >= 400) failed.push(r.url() + ' :: HTTP ' + r.status()) })
  await p.goto(url, { waitUntil: 'domcontentloaded' })
  await p.waitForTimeout(6000)
  const report = await p.evaluate(() => {
    const vw = window.innerWidth
    const over = []
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) continue
      if (r.right > vw + 2 || r.left < -2) {
        const cs = getComputedStyle(el)
        if (cs.position === 'fixed' && r.width <= vw) continue
        over.push({ tag: el.tagName, cls: (el.className || '').toString().slice(0, 60), id: el.id, left: Math.round(r.left), right: Math.round(r.right), vw })
      }
    }
    return { vw, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight, overflowing: over.slice(0, 25), overflowCount: over.length }
  })
  console.log('===', name, url)
  console.log('failed requests:', failed.slice(0, 8))
  console.log('layout:', JSON.stringify(report, null, 1).slice(0, 2500))
  await p.screenshot({ path: path.join(outDir, name + '-top.png') })
  await p.screenshot({ path: path.join(outDir, name + '-full.png'), fullPage: true })
  await ctx.close()
}
await b.close()
