#!/usr/bin/env node
// Probe a configured MCP server's tool list. Tokens are never printed.
import fs from 'node:fs'

const serverName = process.argv[2] || 'runcrate'
const auth = JSON.parse(fs.readFileSync(process.env.HOME + '/.local/share/opencode/mcp-auth.json', 'utf8'))
const entry = auth[serverName]
const token = entry?.tokens?.accessToken || entry?.tokens?.access_token
if (!token) {
  console.log('no token for', serverName)
  process.exit(1)
}
const URL_ = entry.serverUrl
console.log('server:', URL_)

async function rpc(method, params, sessionId) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
  }
  if (sessionId) headers['Mcp-Session-Id'] = sessionId
  const res = await fetch(URL_, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }) })
  const text = await res.text()
  return { status: res.status, sessionId: res.headers.get('mcp-session-id'), body: text }
}

const init = await rpc('initialize', {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'probe', version: '1.0' },
})
if (init.status !== 200) { console.log('init', init.status, init.body.slice(0, 300)); process.exit(1) }
const sid = init.sessionId
await rpc('notifications/initialized', {}, sid)
const list = await rpc('tools/list', {}, sid)
let payload = list.body
if (payload.startsWith('event:')) {
  payload = payload.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n')
}
try {
  const parsed = JSON.parse(payload)
  const tools = parsed.result?.tools || []
  console.log('tool count:', tools.length)
  for (const t of tools) {
    console.log('-', t.name, '::', (t.description || '').split('\n')[0].slice(0, 160))
    if (t.inputSchema?.properties) console.log('   params:', Object.entries(t.inputSchema.properties).map(([k, v]) => `${k}${v.type ? ':' + v.type : ''}${v.description ? ' (' + String(v.description).split('\n')[0].slice(0, 80) + ')' : ''}`).join(', '))
  }
} catch (e) {
  console.log('raw:', payload.slice(0, 1000))
}
