// No test reaches the network: the socket is a stand-in that answers every request with the document's own examples,
// except where a test plants something else.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { liveSockets, spec } from '../scripts/live-sockets.mjs'

const script = fileURLToPath(new URL('../scripts/live-sockets.mjs', import.meta.url))
const example = (name) => structuredClone(spec.components.messages[name].examples[0].payload)
const NAMES = Object.keys(spec.operations).filter((n) => n.endsWith('Subscribe'))
const refusal = (id, code, message, data) => [{ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }]
// The example of a block holds signatures; the check asks for one in full.
const META = { err: null, fee: 5000, preBalances: [1], postBalances: [1], returnData: null }
const full = (frame) => {
  const { signatures, ...block } = frame.params.result.value.block
  frame.params.result.value.block = { ...block, transactions: [{ transaction: { signatures, message: {} }, meta: META, version: 0 }] }
  return frame
}

const ends = (code, reason = '') => Object.assign(new Event('close'), { code, reason })

// plant(method, usual, nth, push, ws) may change the usual frames for one request on the nth socket, or give others.
// Every subscribe gets an id of its own, as from the service.
function stand(plant = () => undefined, opens = () => true) {
  const sent = [], closed = []
  let sockets = 0, subscription = 100
  const connect = () => {
    const ws = new EventTarget(), nth = ++sockets
    const push = (m) => ws.dispatchEvent(Object.assign(new Event('message'), { data: typeof m === 'string' ? m : JSON.stringify(m) }))
    ws.close = () => closed.push(nth)
    ws.send = (text) => {
      const { id, method, params } = JSON.parse(text)
      sent.push({ method, params, nth })
      let usual = [{ ...example('unsubscribed'), id }]
      if (!method.endsWith('Unsubscribe')) {
        const frame = example(method.replace(/Subscribe$/, 'Notification'))
        if (method === 'blockSubscribe') full(frame)
        frame.params.subscription = ++subscription
        usual = [{ ...example('subscribed'), result: subscription, id }, frame]
      }
      setImmediate(() => (plant(method, usual, nth, push, ws) ?? usual).forEach(push))
    }
    setImmediate(() => { if (opens(nth) !== undefined) ws.dispatchEvent(opens(nth) ? new Event('open') : ends(1006)) })
    return ws
  }
  return { connect, sent, closed }
}
const run = async (...args) => {
  const { connect, sent, closed } = stand(...args)
  return { ...(await liveSockets(connect, { wait: 50, pause: 1 })), sent, closed }
}
const subscribed = (out, nth) => out.sent.filter((c) => c.nth === nth && c.method.endsWith('Subscribe')).map((c) => c.method).sort()

test('frames that fit are MATCH: one socket, each subscription ended, the block asked for in full', async () => {
  const out = await run()
  assert.deepEqual([out.code, out.lines], [0, [`total: ${NAMES.length} subscriptions, ${NAMES.length} match, 0 mismatch, 0 not served, 0 unread`]])
  assert.deepEqual([subscribed(out, 1), out.closed], [[...NAMES].sort(), [1]])
  assert.deepEqual(out.sent.filter((c) => c.method.endsWith('Unsubscribe')).length, NAMES.length - 1, 'the server ends the signature subscription itself')
  assert.equal(out.sent.find((c) => c.method === 'signatureSubscribe').params[0], example('logsNotification').params.result.value.signature)
  assert.equal(out.sent.find((c) => c.method === 'blockSubscribe').params[1].transactionDetails, 'full')
})

test('a wrong type in a frame, a reply or an unsubscribe reply is MISMATCH and fails the run', async () => {
  const out = await run((method, usual) => {
    if (method === 'blockSubscribe') usual[1].params.result.value.block.rewards[0].commission = 'none'
    if (method === 'slotSubscribe') usual[1].method = 'rootNotification'
    if (method === 'logsSubscribe') usual[0].jsonrpc = '1.0'
    if (method === 'rootUnsubscribe') usual[0].result = 'true'
    if (method === 'priceUnsubscribe') usual[0].result = false
    // A late frame of the subscription before this one is not this one's.
    if (method === 'programSubscribe') return [usual[0], { ...example('rootNotification'), params: { subscription: 1, result: 'x' } }, usual[1]]
    if (method === 'accountSubscribe') return [] // read by neither pass: a mismatch still decides the exit code
    return usual
  })
  assert.equal(out.code, 1)
  assert.deepEqual(out.lines.slice(0, -1).sort(), [
    'MISMATCH blockSubscribe: frame.params.result.value.block.rewards[].commission: schema says number or null, got string',
    'MISMATCH logsSubscribe: reply.jsonrpc: schema says "2.0", got string',
    'MISMATCH priceSubscribe: unsubscribe reply: false for a subscription this socket holds',
    'MISMATCH rootSubscribe: unsubscribe reply.result: schema says boolean, got string',
    'MISMATCH slotSubscribe: frame.method: schema says "slotNotification", got string',
    'UNREAD accountSubscribe: no reply',
  ])
})

test('a subscription the service does not know fails the run and is not asked again', async () => {
  const out = await run((method, usual) => (method === 'priceSubscribe' ? refusal(usual[0].id, -32601, 'method not found') : undefined))
  assert.deepEqual([out.code, out.lines[0]], [1, 'NOT SERVED priceSubscribe: the service does not serve it'])
  assert.deepEqual(subscribed(out, 2), [])
})

test('no frame, no reply, no unsubscribe reply or a refusal is UNREAD, asked once more on a new socket, and never a pass', async () => {
  const silent = (method, usual) => ({
    slotSubscribe: usual.slice(0, 1),
    rootSubscribe: [],
    slotsUpdatesUnsubscribe: [],
    priceSubscribe: refusal(usual[0].id, -32005, 'busy'),
    accountUnsubscribe: refusal(usual[0].id, -32005, 'busy'),
  })[method]
  const names = ['accountSubscribe', 'priceSubscribe', 'rootSubscribe', 'slotSubscribe', 'slotsUpdatesSubscribe']
  const out = await run(silent)
  assert.equal(out.code, 3)
  assert.deepEqual(out.lines.slice(0, -1).sort(), ['UNREAD accountSubscribe: unsubscribe error -32005', 'UNREAD priceSubscribe: error -32005: busy', 'UNREAD rootSubscribe: no reply', 'UNREAD slotSubscribe: no frame came', 'UNREAD slotsUpdatesSubscribe: no unsubscribe reply'])
  const healed = await run((method, usual, nth) => (nth === 1 ? silent(method, usual) : undefined))
  assert.deepEqual([healed.code, subscribed(healed, 2)], [0, names])
})

test('a frame that may be empty and is proves nothing: UNREAD', async () => {
  const out = await run((method, usual) => {
    if (method === 'blockSubscribe') Object.assign(usual[1].params.result.value, { block: null, err: { UnsupportedTransactionVersion: 1 } })
    if (method === 'priceSubscribe') usual[1].params.result.rows = []
    return usual
  })
  assert.deepEqual([out.code, out.lines.slice(0, -1).sort()], [3, ['UNREAD blockSubscribe: the frame holds nothing', 'UNREAD priceSubscribe: the frame holds nothing']])
  const bare = await run((method, usual) => { if (method === 'blockSubscribe') usual[1].params.result.value.block.transactions = []; return usual })
  assert.deepEqual([bare.code, bare.lines[0]], [3, 'UNREAD blockSubscribe: the frame holds nothing'])
})

test('a frame that is not JSON is MISMATCH, named without its bytes, and the rest is still read', async () => {
  const out = await run((method, usual) => (method === 'slotSubscribe' ? [usual[0], '<html>busy'] : undefined))
  assert.deepEqual([out.code, out.lines], [1, ['MISMATCH slotSubscribe: a frame that is not JSON', `total: ${NAMES.length} subscriptions, ${NAMES.length - 1} match, 1 mismatch, 0 not served, 0 unread`]])
})

test('the second try waits as long as the service asks for', async () => {
  const took = async (retryAfterMs) => {
    const start = performance.now()
    const out = await run((method, usual, nth) => (method === 'slotSubscribe' && nth === 1 ? refusal(usual[0].id, -32005, 'busy', { reason: 'LOAD_SHED', retryable: true, retryAfterMs }) : undefined))
    assert.equal(out.code, 0)
    return performance.now() - start
  }
  assert.ok(await took(undefined) < 1_400)
  assert.ok(await took(1_500) >= 1_499)
})

test('a signature is asked for only with a fresh one, and again only with a newer one', async () => {
  const none = await run((method, usual) => (method === 'logsSubscribe' ? usual.slice(0, 1) : undefined))
  assert.deepEqual([none.code, none.lines.slice(0, 2)], [3, ['UNREAD logsSubscribe: no frame came', 'UNREAD signatureSubscribe: a fresh value it needs was not read']])
  assert.ok(!none.sent.some((c) => c.method === 'signatureSubscribe'))
  const late = await run((method, usual, nth) => {
    if (method === 'logsSubscribe') usual[1].params.result.value.signature = `signature${nth}`
    return method === 'signatureSubscribe' && nth === 1 ? usual.slice(0, 1) : usual
  })
  assert.deepEqual([late.code, late.sent.filter((c) => c.method === 'signatureSubscribe').map((c) => c.params[0])], [0, ['signature1', 'signature2']])
})

test('a socket that closes in mid-run leaves the rest to the second one, at once', async () => {
  const start = performance.now()
  const { connect, sent } = stand((method, usual, nth, push, ws) => {
    if (method !== 'accountSubscribe' || nth !== 1) return undefined
    ws.dispatchEvent(ends(1012, 'draining'))
    return []
  })
  const out = await liveSockets(connect, { wait: 5_000, pause: 1 })
  assert.equal(out.code, 0)
  assert.equal(subscribed({ sent }, 1).length + subscribed({ sent }, 2).length > NAMES.length, true)
  assert.ok(performance.now() - start < 4_000, 'no wait on a closed socket')
})

test('a socket that closes says with what code and why', async () => {
  const out = await run((method, usual, nth, push, ws) => { if (method === 'logsSubscribe') ws.dispatchEvent(ends(1008, 'key_revoked')); return [] })
  assert.deepEqual([out.code, out.lines[0]], [3, 'UNREAD logsSubscribe: the socket closed, 1008 key_revoked'])
})

test('a socket that does not open is tried once more, is closed, and is never a pass', async () => {
  const out = await run(undefined, () => false)
  assert.deepEqual([out.code, out.sent.length, out.lines.at(-1)], [3, 0, `total: ${NAMES.length} subscriptions, 0 match, 0 mismatch, 0 not served, ${NAMES.length} unread`])
  assert.equal(out.lines[0], 'UNREAD logsSubscribe: the socket did not open: the socket closed, 1006')
  const slow = await run(undefined, (nth) => (nth === 1 ? undefined : true))
  assert.deepEqual([slow.code, slow.closed], [0, [1, 2]], 'a handshake that never ends is given up, and its socket closed')
})

// The command itself, with a stand-in WebSocket loaded into its process: it refuses each subscribe with the protocols it
// was opened with, the key among them, and with PLANT set gives slotSubscribe a reply of a wrong type. Its server never
// finishes the close, so the connection stays: the command has to end by itself.
function echo() {
  globalThis.WebSocket = class extends EventTarget {
    constructor(url, protocols) {
      super()
      this.said = `${url} ${protocols.join()}`
      setImmediate(() => this.dispatchEvent(new Event('open')))
      setInterval(() => {}, 1000)
    }
    close() {}
    send(text) {
      const { id, method } = JSON.parse(text)
      const answer = process.env.PLANT && method === 'slotSubscribe' ? { result: 'x' } : { error: { code: -32000, message: this.said } }
      setImmediate(() => this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify({ jsonrpc: '2.0', id, ...answer }) })))
    }
  }
  const later = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => later(fn, Math.min(ms, 20), ...args)
}
const cli = (env) => spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(`(${echo})()`)}`, script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20_000 })

test('the command: the key goes in the subprotocol alone and is never printed, and the exit code is the run\'s', () => {
  const canary = `Canary${process.pid}x${Math.random().toString(36).slice(2)}`
  for (const key of [canary, ['c_serv_', canary].join('')]) {
    const out = cli({ CARBIUM_KEY: key })
    assert.ok(out.stdout.includes('UNREAD slotSubscribe: error -32000: wss://services.carbium.sh carbium,api-key.[key]'), key)
    assert.ok(!(out.stdout + out.stderr).includes(canary))
    assert.equal(out.status, 3)
  }
  assert.equal(cli({ CARBIUM_KEY: canary, PLANT: '1' }).status, 1)
  const bare = cli({})
  assert.deepEqual([bare.status, bare.stdout, bare.stderr], [2, '', 'set CARBIUM_KEY to your c_serv_ key\n'])
})
