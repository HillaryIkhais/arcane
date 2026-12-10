#!/usr/bin/env node
/**
 * fetch-fonts.mjs — download the webfonts each product uses and write a
 * local @font-face stylesheet.
 *
 * Why self-host: the demo is recorded on a machine that may be offline, the
 * video is rendered on a timer, and a judge opening the repo should get the
 * same typography we designed. Google Fonts CDN at runtime is a dependency we
 * do not need.
 *
 * Usage: node scripts/fetch-fonts.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** family -> weights/styles to pull */
const FONTS = {
  'Space Grotesk': {
    weights: [400, 500, 700],
    italic: false,
    variable: true,
  },
  'IBM Plex Mono': {
    weights: [400, 500, 600],
    italic: false,
    variable: false,
  },
  'Instrument Serif': {
    weights: [400],
    italic: true,
    variable: false,
  },
  Inter: {
    weights: [400, 500, 600, 700],
    italic: false,
    variable: true,
  },
  'Archivo Black': {
    weights: [400],
    italic: false,
    variable: false,
  },
  'Space Mono': {
    weights: [400, 700],
    italic: false,
    variable: false,
  },
}

/** Which fonts each product needs. */
const PRODUCTS = {
  gapline: ['Space Grotesk', 'IBM Plex Mono'],
  mergeset: ['Instrument Serif', 'IBM Plex Mono', 'Inter'],
  'intentra-bnb': ['Archivo Black', 'Space Mono', 'Inter'],
}

/**
 * Variable families ship ONE file that covers a weight range. Declaring a
 * separate @font-face per weight would ship the same bytes three times and
 * pin the axis wrong. These get a single ranged rule instead.
 */
const VARIABLE_RANGES = {
  'Space Grotesk': '300 700',
  Inter: '100 900',
}

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

/**
 * Build the css2 family query. Google requires the axes to be listed in
 * alphabetical order and, when more than one axis is present, in the
 * `ital,wght@...` tuple form.
 */
function familyQuery(name, spec) {
  const family = name.replace(/ /g, '+')
  if (spec.italic && spec.variable) {
    return `${family}:ital,wght@0,400;1,400`
  }
  if (spec.italic) {
    // Static family with an italic cut: request both upright and italic.
    const w = spec.weights.join(';')
    return `${family}:ital,wght@0,${w};1,${w}`
  }
  if (spec.variable) {
    return `${family}:wght@400;500;700`
  }
  return `${family}:wght@${spec.weights.join(';')}`
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function fetchCss(name, spec) {
  const url = `https://fonts.googleapis.com/css2?family=${familyQuery(name, spec)}&display=swap`
  let lastStatus = 0
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, accept: 'text/css,*/*;q=0.1' },
    })
    lastStatus = res.status
    if (res.ok) return res.text()
    // Google occasionally answers 400/429 when several stylesheets are
    // requested back to back. Back off and try again.
    await sleep(600 * (attempt + 1))
  }
  throw new Error(`google fonts ${name}: HTTP ${lastStatus} for ${url}`)
}

/** Pull the latin @font-face blocks out of a Google Fonts stylesheet. */
function parseFaces(css) {
  const out = []
  const re = /\/\*\s*([a-z0-9-]+)\s*\*\/\s*@font-face\s*\{([^}]+)\}/gi
  let m
  while ((m = re.exec(css))) {
    const subset = m[1]
    const body = m[2]
    const srcMatch = body.match(/src:\s*url\(([^)]+)\)/)
    if (!srcMatch) continue
    const familyMatch = body.match(/font-family:\s*'([^']+)'/)
    const weightMatch = body.match(/font-weight:\s*([^;]+);/)
    const styleMatch = body.match(/font-style:\s*([^;]+);/)
    const rangeMatch = body.match(/unicode-range:\s*([^;]+);/)
    out.push({
      subset,
      url: srcMatch[1],
      family: familyMatch ? familyMatch[1] : 'sans-serif',
      weight: weightMatch ? weightMatch[1].trim() : '400',
      style: styleMatch ? styleMatch[1].trim() : 'normal',
      range: rangeMatch ? rangeMatch[1].trim() : null,
    })
  }
  return out
}

async function download(url) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, accept: 'font/woff2,*/*;q=0.1' },
    })
    if (res.ok) return Buffer.from(await res.arrayBuffer())
    await sleep(500 * (attempt + 1))
  }
  throw new Error(`font file ${url}: could not download`)
}

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-')
}

async function installProduct(product, families) {
  // The stylesheet lives at <product>/src/fonts.css and references its
  // files as ./fonts/<name>.woff2, so the files must sit in <product>/src/fonts/.
  const srcDir = path.join(ROOT, product, 'src')
  const fontDir = path.join(srcDir, 'fonts')
  await fs.mkdir(fontDir, { recursive: true })

  const blocks = []
  for (const family of families) {
    const spec = FONTS[family]
    if (!spec) throw new Error(`unknown family: ${family}`)
    const css = await fetchCss(family, spec)
    const faces = parseFaces(css).filter((f) => f.subset === 'latin')

    // A variable family: one file, one ranged rule.
    const variableRange = VARIABLE_RANGES[family]
    if (variableRange && faces.length) {
      const face = faces[0]
      const name = `${slug(family)}-variable-${face.style}-latin.woff2`
      const bytes = await download(face.url)
      await fs.writeFile(path.join(fontDir, name), bytes)
      blocks.push(
        `@font-face {\n` +
          `  font-family: '${face.family}';\n` +
          `  font-style: ${face.style};\n` +
          `  font-weight: ${variableRange};\n` +
          `  font-display: swap;\n` +
          `  src: url('./fonts/${name}') format('woff2');\n` +
          (face.range ? `  unicode-range: ${face.range};\n` : '') +
          `}`
      )
      console.log(`  ${product}/${name}  ${(bytes.length / 1024).toFixed(1)} KB  (variable ${variableRange})`)
      continue
    }

    for (const face of faces) {
      const name = `${slug(family)}-${slug(face.weight)}-${face.style}-${face.subset}.woff2`
      const bytes = await download(face.url)
      await fs.writeFile(path.join(fontDir, name), bytes)
      blocks.push(
        `@font-face {\n` +
          `  font-family: '${face.family}';\n` +
          `  font-style: ${face.style};\n` +
          `  font-weight: ${face.weight};\n` +
          `  font-display: swap;\n` +
          `  src: url('./fonts/${name}') format('woff2');\n` +
          (face.range ? `  unicode-range: ${face.range};\n` : '') +
          `}`
      )
      console.log(`  ${product}/${name}  ${(bytes.length / 1024).toFixed(1)} KB`)
    }
  }

  const cssPath = path.join(srcDir, 'fonts.css')
  const header =
    `/* fonts.css — self-hosted webfonts. Generated by scripts/fetch-fonts.mjs.\n` +
    `   Do not hand-edit; re-run the script to refresh.\n` +
    `   Sources: Google Fonts (SIL Open Font License 1.1). */\n\n`
  await fs.writeFile(cssPath, header + blocks.join('\n\n') + '\n')
  console.log(`  -> ${cssPath}`)
}

for (const [product, families] of Object.entries(PRODUCTS)) {
  console.log(`\n=== ${product} ===`)
  await installProduct(product, families)
}
console.log('\ndone.')
