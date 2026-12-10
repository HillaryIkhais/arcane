#!/usr/bin/env node
// tts.mjs — neural narration via the Runcrate speech endpoint.
//
//   node scripts/tts.mjs <lines.json> <outDir> [--voice af_heart] [--model hexgrad/Kokoro-82M]
//
// lines.json: [{ "id": "name", "text": "..." }, ...]
// Writes <outDir>/<id>.mp3 and prints each clip's duration.
//
// The API key is read from the local OpenCode auth store and never printed.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const [linesPath, outDir] = process.argv.slice(2)
if (!linesPath || !outDir) {
  console.error('usage: tts.mjs <lines.json> <outDir> [--voice v] [--model m] [--format wav]')
  process.exit(2)
}
const flag = (name, fallback) => {
  const i = process.argv.indexOf('--' + name)
  return i > -1 ? process.argv[i + 1] : fallback
}
const voice = flag('voice', 'bm_george')
const model = flag('model', 'hexgrad/Kokoro-82M')
const format = flag('format', 'mp3')

const auth = JSON.parse(
  fs.readFileSync(path.join(process.env.HOME, '.local/share/opencode/auth.json'), 'utf8')
)
const apiKey = auth.runcrate?.key
if (!apiKey) {
  console.error('no runcrate key in auth store')
  process.exit(1)
}

const lines = JSON.parse(fs.readFileSync(linesPath, 'utf8'))
fs.mkdirSync(outDir, { recursive: true })

const FFPROBE = '/opt/homebrew/bin/ffprobe'
for (const line of lines) {
  const id = line.id || `line-${String(lines.indexOf(line)).padStart(3, '0')}`
  const out = path.join(outDir, `${id}.${format}`)
  if (!line.text?.trim()) continue
  const res = await fetch('https://api.runcrate.ai/v1/audio/speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, input: line.text, voice, response_format: format === 'wav' ? 'pcm' : 'mp3' }),
  })
  if (!res.ok) {
    console.error(`${id}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`)
    process.exitCode = 1
    continue
  }
  const buf = Buffer.from(await res.arrayBuffer())
  fs.writeFileSync(out, buf)
  let duration = 0
  try {
    duration = parseFloat(
      execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', out])
        .toString()
        .trim()
    )
  } catch {}
  console.log(`${id}\t${duration.toFixed(2)}s\t${line.text.slice(0, 60)}`)
}
