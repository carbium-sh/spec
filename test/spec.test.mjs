// Each check returns the problems it finds, so every test first shows the check catching a planted problem.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { validateOpenRPCDocument } from '@open-rpc/schema-utils-js'
import Ajv from 'ajv'
import { build, print } from '../scripts/build-asyncapi.mjs'

const json = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'))
const doc = json('openrpc.json')
const sockets = json('asyncapi.json')
const served = json('served.json')
const copy = (x) => structuredClone(x)
const unsubscribe = (name) => name.replace(/Subscribe$/, 'Unsubscribe')

function invalid(d) {
  const result = validateOpenRPCDocument(d)
  return result === true ? [] : [result.message]
}

function names(d) {
  const want = new Set([...served.rpc, ...served.ws, ...served.ws.map(unsubscribe)])
  const have = d.methods.map((m) => m.name)
  return [
    ...[...want].filter((n) => !have.includes(n)).map((n) => `served but missing: ${n}`),
    ...have.filter((n) => !want.has(n)).map((n) => `listed but not served: ${n}`),
    ...have.filter((n, i) => have.indexOf(n) !== i).map((n) => `listed twice: ${n}`),
  ]
}

function shapes(d) {
  const ajv = new Ajv({ strict: false })
  const out = []
  for (const m of d.methods) {
    if (!Array.isArray(m.params) || !m.result?.schema) { out.push(`${m.name}: no params or no result`); continue }
    if (!m.examples?.length) { out.push(`${m.name}: no example`); continue }
    const given = new Map(m.examples[0].params.map((p) => [p.name, p.value]))
    for (const p of m.params) {
      if (!given.has(p.name)) { if (p.required) out.push(`${m.name}: the example lacks ${p.name}`); continue }
      if (!ajv.validate({ components: d.components, allOf: [p.schema] }, given.get(p.name))) out.push(`${m.name}: the example's ${p.name} does not fit its schema (${ajv.errorsText()})`)
    }
    for (const name of given.keys()) if (!m.params.some((p) => p.name === name)) out.push(`${m.name}: the example gives ${name}, which is not a param`)
  }
  return out
}

// The word may appear only as a field name the services themselves send, never in our own text.
function wording(d) {
  const out = []
  const walk = (node, path, fieldList) => {
    if (typeof node === 'string') { if (/validator/i.test(node) && !(fieldList && node === 'validator')) out.push(`${path}: ${node.slice(0, 60)}`) }
    else if (Array.isArray(node)) node.forEach((x, i) => walk(x, `${path}[${i}]`, path.endsWith('.required')))
    else if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) walk(value, `${path}.${key}`, false)
  }
  walk(d, d.openrpc ? 'openrpc' : 'asyncapi', false)
  return out
}

test('openrpc.json is a valid OpenRPC document', () => {
  const bad = copy(doc)
  delete bad.methods[0].params
  assert.notDeepEqual(invalid(bad), [], 'a method without params must be refused')
  assert.deepEqual(invalid(doc), [])
})

test('it lists exactly the served methods', () => {
  const less = copy(doc)
  less.methods = less.methods.filter((m) => m.name !== 'getSlot')
  assert.deepEqual(names(less), ['served but missing: getSlot'])
  const more = copy(doc)
  more.methods.push({ ...more.methods[0], name: 'notAMethod' })
  assert.deepEqual(names(more), ['listed but not served: notAMethod'])
  assert.deepEqual(names(doc), [])
  assert.equal(doc.methods.length, served.rpc.length + 2 * served.ws.length)
})

test('every method has params, a result and an example that fits its schemas', () => {
  const bad = copy(doc)
  bad.methods.find((m) => m.name === 'getBalance').examples[0].params[0].value = 5
  assert.equal(shapes(bad).length, 1, 'a number where an address belongs must be refused')
  const bare = copy(doc)
  delete bare.methods.find((m) => m.name === 'getSlot').result
  assert.deepEqual(shapes(bare), ['getSlot: no params or no result'])
  assert.deepEqual(shapes(doc), [])
})

test('fee_payer takes a key, null, or a key with repaid false, and no other object', () => {
  const { schema } = doc.methods.find((m) => m.name === 'swap').params.find((p) => p.name === 'fee_payer'), key = 'So11111111111111111111111111111111111111112'
  const fits = new Ajv({ strict: false }).compile({ components: doc.components, allOf: [schema] })
  assert.deepEqual([key, null, { key, repaid: false }].map((v) => fits(v)), [true, true, true])
  assert.deepEqual([{ key, repaid: true }, { key }, { repaid: false }, { key, repaid: false, x: 1 }, 5].map((v) => fits(v)), [false, false, false, false, false])
})

// A schema name must come from the SDK's types alone, never from a file position or the build folder.
const positional = (d) => Object.keys(d.components.schemas).filter((name) => /\d{6,}|structure|def_(?:interface|type|enum|alias)|_ts_\d/.test(name))

test('no schema name depends on where the build ran', () => {
  // One plant per form, each with no long digit run and no other form in it, so its own pattern must catch it.
  for (const name of ['Account123456', 'WithContext_structure_src_x_41_58', 'WithContext_def_interface_x_59_89', 'X_def_type_x_5_9', 'X_def_enum_x_5_9', 'X_def_alias_x_5_9', 'WithContext_src_ws_ts_4091']) {
    const bad = copy(doc)
    bad.components.schemas[name] = {}
    assert.deepEqual(positional(bad), [name])
  }
  assert.deepEqual(positional(doc), [])
})

test('our own text never uses the word the copy rule reserves for service error strings', () => {
  const bad = copy(doc)
  bad.info.description += ' Answers come from a validator.'
  assert.equal(wording(bad).length, 1)
  assert.deepEqual([...wording(doc), ...wording(sockets)], [])
})

// asyncapi.json: the official AsyncAPI 3.0.0 schema. It carries draft-07 itself, which ajv already holds.
const asyncapiSchema = createRequire(import.meta.url)('@asyncapi/specs/schemas/3.0.0.json')
const isAsyncapi = new Ajv({ strict: false }).compile({ ...asyncapiSchema, definitions: Object.fromEntries(Object.entries(asyncapiSchema.definitions).filter(([id]) => !id.startsWith('http://json-schema.org/'))) })

test('asyncapi.json is a valid AsyncAPI 3.0.0 document, exactly as the builder writes it', () => {
  const bad = copy(sockets)
  bad.operations.slotSubscribe.action = 'subscribe'
  assert.equal(isAsyncapi(bad), false, 'an action the format does not know must be refused')
  assert.equal(isAsyncapi(sockets), true, JSON.stringify(isAsyncapi.errors))
  const text = readFileSync(new URL('../asyncapi.json', import.meta.url), 'utf8')
  assert.equal(text, print(build()))
  assert.ok(text.includes('"rentEpoch": 18446744073709551615') && !text.includes('18446744073709552000'), 'the largest u64 is printed as the socket sends it')
})

// The document's wiring, one line each: every operation with its message and its replies, and how a client gets in.
const last = (ref) => ref.split('/').pop()
const WIRED = [
  ...served.ws.flatMap((n) => [
    `${n}: send ${n}, reply subscribed or error`,
    `${unsubscribe(n)}: send ${unsubscribe(n)}, reply unsubscribed or error`,
    `${n.replace(/Subscribe$/, 'Notification')}: receive ${n.replace(/Subscribe$/, 'Notification')}`,
  ]),
  'mainnet: wss services.carbium.sh, key in header x-api-key or header Sec-WebSocket-Protocol or query api-key',
]
function wiring(d) {
  const names = (messages) => messages.map((m) => last(m.$ref)).join(' or ')
  const have = [
    ...Object.entries(d.operations).map(([n, o]) => `${n}: ${o.action} ${names(o.messages)}${o.reply ? `, reply ${names(o.reply.messages)}` : ''}`),
    ...Object.entries(d.servers).map(([n, s]) => `${n}: ${s.protocol} ${s.host}, key in ${(s.security ?? []).map((one) => d.components.securitySchemes[last(one.$ref)]).map((one) => `${one.in} ${one.name}`).join(' or ')}`),
  ]
  const at = (ref) => ref.slice(2).split('/').reduce((node, key) => node?.[key], d)
  const refs = [...JSON.stringify(d).matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1])
  return [
    ...WIRED.filter((line) => !have.includes(line)).map((line) => `missing: ${line}`),
    ...have.filter((line) => !WIRED.includes(line)).map((line) => `wrong: ${line}`),
    ...new Set(refs.filter((ref) => !at(ref)).map((ref) => `goes nowhere: ${ref}`)),
    ...Object.entries(d.channels.socket.messages).filter(([n, m]) => last(m.$ref) !== n || at(m.$ref)?.name !== n).map(([n]) => `another message under the name ${n}`),
  ]
}

test('asyncapi.json: each operation has its own message and replies, and the server its address and keys', () => {
  const wrong = (change) => {
    const bad = copy(sockets)
    change(bad)
    return wiring(bad).filter((line) => !line.startsWith('missing: '))
  }
  assert.deepEqual(wrong((d) => { d.operations.slotUnsubscribe.reply.messages[0].$ref = '#/channels/socket/messages/subscribed' }), ['wrong: slotUnsubscribe: send slotUnsubscribe, reply subscribed or error'])
  assert.deepEqual(wrong((d) => { d.operations.slotSubscribe.reply.messages.pop() }), ['wrong: slotSubscribe: send slotSubscribe, reply subscribed'])
  assert.deepEqual(wrong((d) => { d.operations.slotNotification.messages[0].$ref = '#/channels/socket/messages/rootNotification' }), ['wrong: slotNotification: receive rootNotification'])
  assert.deepEqual(wrong((d) => { d.operations.logsNotification.action = 'send' }), ['wrong: logsNotification: send logsNotification'])
  assert.deepEqual(wrong((d) => { d.components.securitySchemes.header.name = 'api-key' }), ['wrong: mainnet: wss services.carbium.sh, key in header api-key or header Sec-WebSocket-Protocol or query api-key'])
  assert.deepEqual(wrong((d) => { delete d.servers.mainnet.security }), ['wrong: mainnet: wss services.carbium.sh, key in '])
  assert.deepEqual(wrong((d) => { d.channels.socket.messages.slotNotification.$ref = '#/components/messages/rootNotification' }), ['another message under the name slotNotification'])
  assert.deepEqual(wrong((d) => { delete d.components.messages.slotNotification }), ['goes nowhere: #/components/messages/slotNotification', 'another message under the name slotNotification'])
  const less = copy(sockets)
  delete less.operations.rootUnsubscribe
  assert.deepEqual(wiring(less), ['missing: rootUnsubscribe: send rootUnsubscribe, reply unsubscribed or error'])
  assert.deepEqual(wiring(sockets), [])
})

// Code generators name a type by its title: each object of ours needs one, its own, and none beside a $ref, where it is ignored.
function titles(d) {
  const seen = new Map(Object.keys(d.components.schemas).map((name) => [name, 'schemas']))
  const out = []
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return
    if (node.$ref && node.title) out.push(`ignored beside a $ref: ${path}`)
    if (path.startsWith('messages.') && (node.properties || (node.allOf && /^[A-Z]/.test(node.title)))) {
      if (!node.title) out.push(`no title: ${path}`)
      else if (seen.has(node.title)) out.push(`${node.title}: ${path} and ${seen.get(node.title)}`)
      else seen.set(node.title, path)
    }
    for (const [key, value] of Object.entries(node)) walk(value, `${path}.${key}`)
  }
  for (const [name, m] of Object.entries(d.components.messages)) walk(m.payload, `messages.${name}`)
  for (const [name, s] of Object.entries(d.components.schemas)) walk(s, `schemas.${name}`)
  return out
}

test('every object of a message has a title of its own', () => {
  const bad = copy(sockets)
  bad.components.messages.accountSubscribe.payload.properties.params.items[1].title = 'config'
  bad.components.messages.programSubscribe.payload.properties.params.items[1].title = 'config'
  bad.components.messages.priceNotification.payload.title = 'PriceNotification'
  delete bad.components.messages.error.payload.properties.error.title
  bad.components.schemas.EncodedData.anyOf[0].items[1].title = 'encoding'
  assert.deepEqual(titles(bad), [
    'PriceNotification: messages.priceNotification and schemas',
    'config: messages.programSubscribe.properties.params.items.1 and messages.accountSubscribe.properties.params.items.1',
    'no title: messages.error.properties.error',
    'ignored beside a $ref: schemas.EncodedData.anyOf.0.items.1',
  ])
  assert.deepEqual(titles(sockets), [])
})

test('no example of asyncapi.json is a placeholder: a mock or a try-it tool sends it as it stands', () => {
  const placeholders = (d) => Object.values(d.components.messages).filter((m) => JSON.stringify(m.examples).includes('"<')).map((m) => m.name)
  const bad = copy(sockets)
  bad.components.messages.signatureSubscribe.examples[0].payload.params[0] = '<signature>'
  assert.deepEqual(placeholders(bad), ['signatureSubscribe'])
  assert.deepEqual(placeholders(sockets), [])
})

const fits = (d, schema, value) => new Ajv({ strict: false }).validate({ components: { schemas: d.components.schemas }, allOf: [schema] }, value)

test('each message fits its own payload schema, and a reply fits exactly one of the messages it may be', () => {
  const { messages } = sockets.components
  for (const [name, m] of Object.entries(messages)) {
    const { jsonrpc, ...rest } = m.examples[0].payload
    assert.equal(fits(sockets, m.payload, rest), false, `${name} without jsonrpc must be refused`)
    assert.equal(fits(sockets, m.payload, { jsonrpc, ...rest }), true, name)
  }
  const replies = ['subscribed', 'unsubscribed', 'error']
  for (const name of replies) assert.deepEqual(replies.filter((other) => fits(sockets, messages[other].payload, messages[name].examples[0].payload)), [name])
})

test('a request and a frame are held to their own method name, a request to its params', () => {
  const { messages } = sockets.components
  const address = 'SysvarC1ock11111111111111111111111111111111'
  const call = (method, params) => ({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) })
  const takes = (name, value) => fits(sockets, messages[name].payload, value)
  for (const name of served.ws) for (const other of [name, unsubscribe(name), name.replace(/Subscribe$/, 'Notification')]) assert.equal(takes(other, { ...messages[other].examples[0].payload, method: 'getSlot' }), false, other)
  assert.deepEqual([[address], [address, { encoding: 'base64' }]].map((p) => takes('accountSubscribe', call('accountSubscribe', p))), [true, true])
  assert.deepEqual([undefined, [], [5], [address, { commitment: 'soon' }], [address, {}, {}]].map((p) => takes('accountSubscribe', call('accountSubscribe', p))), [false, false, false, false, false])
  assert.deepEqual([undefined, [], [{}]].map((p) => takes('slotSubscribe', call('slotSubscribe', p))), [true, true, false])
  assert.deepEqual([undefined, [1], ['1']].map((p) => takes('slotUnsubscribe', call('slotUnsubscribe', p))), [false, true, false])
})

test('a block frame may carry returnData null and commission null, as the socket sends them', () => {
  const meta = { err: null, fee: 5000, preBalances: [1], postBalances: [1], returnData: null }
  const reward = { pubkey: 'r', lamports: 1, postBalance: 2, rewardType: 'Fee', commission: null }
  for (const d of [doc, sockets]) {
    const [TransactionMeta, Reward] = ['TransactionMeta', 'Reward'].map((name) => ({ $ref: `#/components/schemas/${name}` }))
    assert.deepEqual([fits(d, TransactionMeta, meta), fits(d, Reward, reward)], [true, true])
    assert.deepEqual([fits(d, TransactionMeta, { ...meta, returnData: 'none' }), fits(d, Reward, { ...reward, commission: 'none' })], [false, false])
  }
})
