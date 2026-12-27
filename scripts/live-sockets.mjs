// Opens one WebSocket, takes one frame of each subscription in asyncapi.json, and checks the reply, the frame and the
// unsubscribe's reply against it, so a wrong type in the spec is caught here and not by a user.
// Usage: CARBIUM_KEY=<your c_serv_ key> node scripts/live-sockets.mjs
// Exits 0 when every subscription matched, 1 on a mismatch or a subscription the services do not serve, 2 without a
// key, 3 when any is still unread after its one retry, a few seconds later on a new socket.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import Ajv from 'ajv'
import { mismatches, scrub } from './live-check.mjs'

export const spec = JSON.parse(readFileSync(new URL('../asyncapi.json', import.meta.url), 'utf8'))

// In this order: a logs frame gives the signature the next one asks for. It is read at processed, so that the signature
// subscription is there before the transaction is finalized.
const FIRST = ['logsSubscribe', 'signatureSubscribe']
// Params other than the message's example. A block is asked for in full: the shape with the most fields.
const FILLS = {
  logsSubscribe: () => ['all', { commitment: 'processed' }],
  signatureSubscribe: ({ signature }) => signature && [signature, { commitment: 'finalized' }],
  blockSubscribe: () => ['all', { encoding: 'json', transactionDetails: 'full', showRewards: true, maxSupportedTransactionVersion: 1 }],
}
// A frame that may be empty is no proof of its shape when it is.
const HOLDS = {
  blockSubscribe: (result) => result?.value?.block?.transactions?.length,
  priceSubscribe: (result) => result?.rows?.length,
}

class NotJson extends Error {}

// The messages of one socket: next() gives the first that matches, from those that came since the last next() on, or
// nothing once the wait is over or the socket is closed. A frame that is not JSON is an error for whoever waits next.
function reader(ws, wait) {
  let kept = [], waiting, closed
  const settle = (m) => { clearTimeout(waiting?.timer); waiting?.resolve(m); waiting = undefined }
  ws.addEventListener('message', ({ data }) => {
    let m
    try { m = JSON.parse(data) } catch { m = new NotJson() }
    if (waiting && (m instanceof NotJson || waiting.match(m))) settle(m)
    else kept.push(m)
  })
  ws.addEventListener('close', ({ code, reason }) => { closed = `the socket closed, ${[code, reason].filter(Boolean).join(' ') || 'no code'}`; settle() })
  const next = async (match) => {
    const hit = kept.find((m) => m instanceof NotJson || match(m))
    kept = []
    const m = hit || closed ? hit : await new Promise((resolve) => { waiting = { match, resolve, timer: setTimeout(settle, wait) } })
    if (m instanceof NotJson) throw m
    return m
  }
  return { next, closed: () => closed }
}

// One pass over the named subscriptions, on one socket from connect().
async function pass(connect, doc, names, fresh, wait) {
  const ajv = new Ajv({ strict: false, allErrors: true, verbose: true })
  const compiled = new Map()
  const problems = (name, value, label) => {
    if (!compiled.has(name)) compiled.set(name, ajv.compile({ components: doc.components, allOf: [doc.components.messages[name].payload] }))
    const validate = compiled.get(name)
    return validate(value) ? [] : mismatches(validate.errors, value, label)
  }
  const ws = connect()
  const { next, closed } = reader(ws, wait)
  const opened = await new Promise((resolve) => {
    const timer = setTimeout(resolve, wait, false)
    for (const type of ['open', 'close', 'error']) ws.addEventListener(type, () => { clearTimeout(timer); resolve(type === 'open') })
  })
  if (!opened) {
    ws.close()
    const why = `the socket did not open${closed() ? `: ${closed()}` : ''}`
    return Object.fromEntries(names.map((name) => [name, { kind: 'UNREAD', why }]))
  }

  let id = 0
  const ask = (method, params) => {
    const call = { jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }
    const reply = next((m) => m.id === call.id)
    ws.send(JSON.stringify(call))
    return reply
  }
  const read = async (name) => {
    const params = FILLS[name] ? FILLS[name](fresh) : doc.components.messages[name].examples[0].payload.params
    if (FILLS[name] && !params) return { kind: 'UNREAD', why: 'a fresh value it needs was not read' }
    const ack = await ask(name, params)
    if (!ack) return { kind: 'UNREAD', why: closed() ?? 'no reply' }
    if (ack.error?.code === -32601) return { kind: 'NOT SERVED', why: 'the service does not serve it' }
    if (ack.error) return { kind: 'UNREAD', why: `error ${ack.error.code}: ${String(ack.error.message ?? '').slice(0, 100)}`, after: ack.error.data?.retryAfterMs }
    const wrong = problems('subscribed', ack, 'reply')
    const frame = await next((m) => m.params?.subscription === ack.result)
    if (frame) wrong.push(...problems(name.replace(/Subscribe$/, 'Notification'), frame, 'frame'))
    if (name === 'logsSubscribe') fresh.signature = frame?.params?.result?.value?.signature
    let unread = !frame ? closed() ?? 'no frame came' : HOLDS[name] && !HOLDS[name](frame.params.result) ? 'the frame holds nothing' : undefined
    // The server ends a signature subscription itself, with its one frame.
    if (name !== 'signatureSubscribe' || !frame) {
      const done = await ask(name.replace(/Subscribe$/, 'Unsubscribe'), [ack.result])
      if (!done || done.error) unread ??= done ? `unsubscribe error ${done.error.code}` : closed() ?? 'no unsubscribe reply'
      else if (done.result === false) wrong.push('unsubscribe reply: false for a subscription this socket holds')
      else wrong.push(...problems('unsubscribed', done, 'unsubscribe reply'))
    }
    return wrong.length ? { kind: 'MISMATCH', why: wrong.join('; ') } : unread ? { kind: 'UNREAD', why: unread } : { kind: 'MATCH' }
  }
  const results = {}
  for (const name of names) {
    results[name] = await read(name).catch((e) => {
      if (e instanceof NotJson) return { kind: 'MISMATCH', why: 'a frame that is not JSON' }
      throw e
    })
  }
  ws.close(1000)
  return results
}

// Returns the exit code, the lines to print (one per subscription that is not MATCH, then the total) and each result.
export async function liveSockets(connect, { doc = spec, wait = 30_000, pause = 5_000 } = {}) {
  const all = Object.keys(doc.operations).filter((name) => name.endsWith('Subscribe'))
  const names = [...FIRST, ...all.filter((name) => !FIRST.includes(name))]
  const results = await pass(connect, doc, names, {}, wait)
  const kinds = (kind) => names.filter((name) => results[name].kind === kind)
  // A refusal is the service's state, not a shape: each UNREAD subscription is tried once more. One for a signature needs a
  // new logs frame first; the verdict logsSubscribe already has stands.
  const unread = kinds('UNREAD')
  if (unread.length) {
    // As long as the service asks for, a minute at most.
    await new Promise((resolve) => setTimeout(resolve, Math.max(pause, ...unread.map((name) => Math.min(Number(results[name].after) || 0, 60_000)))))
    const again = await pass(connect, doc, unread.includes('signatureSubscribe') ? [...new Set(['logsSubscribe', ...unread])] : unread, {}, wait)
    for (const name of unread) results[name] = again[name]
  }
  const count = (kind) => kinds(kind).length
  const lines = names.filter((name) => results[name].kind !== 'MATCH').map((name) => scrub(`${results[name].kind} ${name}: ${results[name].why}`))
  lines.push(`total: ${names.length} subscriptions, ${count('MATCH')} match, ${count('MISMATCH')} mismatch, ${count('NOT SERVED')} not served, ${count('UNREAD')} unread`)
  return { code: count('MISMATCH') || count('NOT SERVED') ? 1 : count('UNREAD') ? 3 : 0, lines, results }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const key = process.env.CARBIUM_KEY
  if (!key) {
    console.error('set CARBIUM_KEY to your c_serv_ key')
    process.exit(2)
  }
  const { host, protocol } = spec.servers.mainnet
  const { code, lines } = await liveSockets(() => new WebSocket(`${protocol}://${host}`, ['carbium', `api-key.${key}`]))
  // Ends here even while the server has not finished its side of the close: an open connection would keep the process alive.
  process.stdout.write(lines.map((line) => `${line.replaceAll(key, '[key]')}\n`).join(''), () => process.exit(code))
}
