// The runtime's synchronous bridge to a resident embedding helper (0.12.4). The runtime is synchronous
// throughout, so a request to the helper is this short process: it reads the helper's descriptor,
// connects to 127.0.0.1:<port>, sends one JSON line {"token","op",…} and copies the helper's reply
// lines to stdout.
//   node client.mjs <descriptor> embed   < stdin: JSON array of {"id","text"}
//   node client.mjs <descriptor> ping|stop
// Exit: 0 answered · 3 unreachable (refused, reset, timed out) · 4 descriptor unreadable · 5 token refused.
// Who started the helper does not matter — the runtime itself, or a host such as Hammoc — only the
// descriptor does.
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'

const [descPath, op] = process.argv.slice(2)
let d
try { d = JSON.parse(readFileSync(descPath, 'utf8')) } catch { process.exit(4) }
if (d?.protocol !== 1 || !Number.isInteger(d.port) || typeof d.token !== 'string') process.exit(4)
const items = op === 'embed' ? JSON.parse(readFileSync(0, 'utf8') || '[]') : undefined
const sock = connect({ host: '127.0.0.1', port: d.port })
const chunks = []
sock.setTimeout(Number(process.env.WEAVEDOC_EMBED_CLIENT_TIMEOUT_MS ?? 120000), () => { sock.destroy(); process.exit(3) })
sock.on('connect', () => sock.write(JSON.stringify({ token: d.token, op, ...(items ? { items } : {}) }) + '\n'))
sock.on('data', c => chunks.push(c))
sock.on('error', () => process.exit(3))
sock.on('end', () => {
  const text = Buffer.concat(chunks).toString('utf8')
  if (/^\{"ok":false,"error":"token"\}/.test(text)) process.exit(5)
  process.stdout.write(text)
  process.exitCode = 0
})
