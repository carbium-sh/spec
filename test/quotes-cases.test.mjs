// Each check returns the problems it finds, so every test first shows the check catching a planted problem.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import protobuf from 'protobufjs'
import protojson from 'protobufjs/ext/protojson.js'
import { build, print, types } from '../scripts/build-quotes-cases.mjs'

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
const text = read('quotes-cases.json')
const cases = JSON.parse(text)
const root = protobuf.parse(read('proto/carbium/quotes/v1/quotes.proto')).root.resolveAll()
const type = (name) => root.lookupType(`carbium.quotes.v1.${name}`)
const decode = (t, b64) => protojson.toJson(t, t.decode(Buffer.from(b64, 'base64')))
const copy = (x) => structuredClone(x)
const same = (a, b) => { try { assert.deepStrictEqual(a, b); return true } catch { return false } }
const CALLS = { quote: 'Quote', swap: 'Swap', prices: 'Prices', health: 'Health' }

// message_b64 must be exactly what message says, with no field the contract does not know and no zero written out.
function messages(c) {
  const out = []
  for (const row of [...c.requests.filter((r) => !r.http), ...c.answers]) {
    const t = type(CALLS[row.method] + (row.result ? 'Response' : 'Request'))
    if (!same(decode(t, row.message_b64), row.message)) out.push(`${row.name}: message_b64 is not its message`)
    if (!row.result && row.call !== CALLS[row.method]) out.push(`${row.name}: calls ${row.call}`)
  }
  return out
}

function names(c) {
  const all = Object.entries(c).flatMap(([table, rows]) => rows.map((r) => `${table}: ${r.name ?? r.grpc_status}`))
  return all.filter((n, i) => all.indexOf(n) !== i)
}

// The status inside the details is the call's own, and the QuoteError says what error, http_status and headers say.
function refusals(c) {
  const out = []
  for (const row of c.refusals) {
    const bad = (what) => out.push(`${row.name}: ${what}`)
    const status = decode(types.Status, row.details_b64)
    if (status.code !== row.grpc_status || status.message !== row.grpc_message) bad('another status inside the details')
    const [first, second] = status.details
    if (first.typeUrl !== 'type.googleapis.com/carbium.quotes.v1.QuoteError') bad('its first detail is no QuoteError')
    const e = decode(type('QuoteError'), first.value)
    if (e.code !== row.error.code || e.message !== row.error.message || e.httpStatus !== row.http_status) bad('another code, message or HTTP status')
    const typed = Object.fromEntries(['reason', 'why', 'retryable'].filter((k) => e[k] !== undefined).map((k) => [k, e[k]]))
    const data = e.dataCut ? (Object.keys(typed).length ? typed : undefined) : e.dataJson && JSON.parse(e.dataJson)
    if (!same(data, row.error.data)) bad('another data')
    if (e.dataCut && e.dataJson) bad('data that is cut and there')
    if (e.retryAfterMs !== row.headers['retry-after-ms'] || row.metadata['x-request-id'] !== row.headers['x-request-id']) bad('another header')
    const wait = second && decode(types.RetryInfo, second.value).retryDelay
    if (second && second.typeUrl !== 'type.googleapis.com/google.rpc.RetryInfo') bad('its second detail is no RetryInfo')
    if ((wait && String(Number(wait.seconds ?? 0) * 1000 + (wait.nanos ?? 0) / 1e6)) !== e.retryAfterMs) bad('another wait in the RetryInfo')
  }
  return out
}

test('the committed cases are exactly what the builder writes', () => {
  assert.notEqual(print({ ...build(), answers: [] }), text)
  assert.equal(print(build()), text)
})

test('every message_b64 decodes to its message, and no two rows of a table share a name', () => {
  const bad = copy(cases)
  bad.answers[0].message.destAmountOut += '0'
  bad.requests[1].name = bad.requests[0].name
  assert.deepEqual(messages(bad), [`${bad.answers[0].name}: message_b64 is not its message`])
  assert.deepEqual(names(bad), [`requests: ${bad.requests[0].name}`])
  assert.deepEqual([...messages(cases), ...names(cases)], [])
})

test('every refusal says the same in its details, its headers and its error', () => {
  const bad = copy(cases)
  const row = bad.refusals.find((r) => r.headers['retry-after-ms'])
  row.headers['retry-after-ms'] = '1'
  assert.deepEqual(refusals(bad), [`${row.name}: another header`])
  assert.deepEqual(refusals(cases), [])
})

// As services.carbium.sh:2053 sent it for one base unit of SOL into USDC, 27 Dec 2026.
const SENT = 'CAMSLmFtb3VudCB0b28gc21hbGw6IHRoZSBvdXRwdXQgcm91bmRzIHRvIG5vdGhpbmca/QEKMHR5cGUuZ29vZ2xlYXBpcy5jb20vY2FyYml1bS5xdW90ZXMudjEuUXVvdGVFcnJvchLIAQimgf7///////8BEJADGi5hbW91bnQgdG9vIHNtYWxsOiB0aGUgb3V0cHV0IHJvdW5kcyB0byBub3RoaW5nIgtkdXN0X2Ftb3VudCoTb3V0X3dpdGhpbl9yb3VuZGluZ0JmeyJzdGF0dXMiOjQyMiwiY29kZSI6ImR1c3RfYW1vdW50Iiwid2h5Ijoib3V0X3dpdGhpbl9yb3VuZGluZyIsIm1pbl9vdXRfYXRvbXMiOjExLCJtaW5fYW1vdW50X2luIjoxODB9'

test('a refusal is built byte for byte as the service sends it', () => {
  const row = cases.refusals.find((r) => r.error.data?.code === 'dust_amount')
  assert.equal(row.details_b64.replace(/=+$/, ''), SENT)
})

test('every field of a request and of an answer is in a row', () => {
  const seen = { Request: {}, Response: {} }
  const walk = (t, message, at) => {
    for (const [key, value] of Object.entries(message)) {
      (at[t.name] ??= new Set()).add(key)
      const inner = t.fields[key].resolvedType
      if (inner) for (const one of [value].flat()) walk(inner, one, at)
    }
  }
  const unused = (c) => {
    seen.Request = {}, seen.Response = {}
    for (const r of c.requests) if (r.message) walk(type(`${r.call}Request`), r.message, seen.Request)
    for (const r of c.answers) walk(type(`${CALLS[r.method]}Response`), r.message, seen.Response)
    return Object.values(seen).flatMap((at) => Object.entries(at)).flatMap(([name, keys]) => Object.keys(type(name).fields).filter((f) => !keys.has(f)).map((f) => `${name}.${f}`))
  }
  const less = copy(cases)
  for (const r of less.requests) delete r.message?.xmm
  assert.deepEqual(unused(less), ['QuoteRequest.xmm', 'QuoteRequest.more', 'SwapRequest.more'])
  // A name the table does not know goes over HTTP, so nothing is ever sent in more.
  assert.deepEqual(unused(cases), ['QuoteRequest.more', 'SwapRequest.more'])
})
