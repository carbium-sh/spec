#!/usr/bin/env node
// Builds asyncapi.json: the WebSocket subscriptions of openrpc.json as an AsyncAPI 3.0.0 document, for the tools that
// read that format. Every params and frame schema is the one openrpc.json holds; the example frames are in examples.json.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const json = (name) => JSON.parse(readFileSync(join(root, name), 'utf8'))
const GUIDE = { url: 'https://carbium.sh/skill/websocket.md' }

const SUMMARY = {
  accountSubscribe: 'One account, each time it changes. An account outside the coverage in the guide is acknowledged too, but sends nothing.',
  blockSubscribe: 'Every block, or only those that touch one account or program. Always send maxSupportedTransactionVersion 1: with 0, a block that holds a version 1 transaction comes with block null.',
  logsSubscribe: 'The logs of every transaction, or of those that mention one address.',
  priceSubscribe: 'The price table, or the 1 to 1,000 mints you name: a snapshot first, then the changed rows. It needs a quote plan with price streams.',
  programSubscribe: 'The accounts a program owns, each time one changes, through at most 4 filters. It takes the programs in https://carbium.sh/stream-programs.txt and refuses any other with -32010.',
  rootSubscribe: 'Each new root slot.',
  signatureSubscribe: 'One transaction, once: the server ends the subscription with its one notification. Subscribe before you send the transaction.',
  slotSubscribe: 'Each new slot.',
  slotsUpdatesSubscribe: "Each step in a slot's life, from its first shred to root.",
}

const VERSION = { type: 'string', const: '2.0' }
const ID = { type: ['integer', 'string'] }
const object = (name, properties, optional = []) => ({ title: name, type: 'object', properties, required: Object.keys(properties).filter((k) => !optional.includes(k)) })
// Code generators name a type by its title, so every object of ours has one that no schema of openrpc.json has.
const title = (name) => name[0].toUpperCase() + name.slice(1)
const message = (name, summary, payload, example, description) => ({
  name,
  title: name,
  summary,
  ...(description ? { description } : {}),
  ...(payload.properties.id ? { correlationId: { location: '$message.payload#/id' } } : {}),
  payload,
  examples: [example],
})

// The format ignores a title beside a $ref: around a plain value the $ref goes into an allOf, any other keeps its own name.
const target = (schema, all) => (schema.$ref ? all[schema.$ref.split('/').pop()] : schema)
const plain = (schema, all) => ['string', 'integer', 'number', 'boolean'].includes(target(schema, all).type) && !target(schema, all).enum
const titled = (name, schema) => (schema.$ref ? { title: name, allOf: [{ $ref: schema.$ref }] } : { ...schema, title: name })
const retitled = (node, all) => {
  if (Array.isArray(node)) return node.map((item) => retitled(item, all))
  if (!node || typeof node !== 'object') return node
  if (typeof node.$ref === 'string') return node.title && plain(node, all) ? titled(node.title, node) : { $ref: node.$ref }
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, retitled(value, all)]))
}

// A request's params as a tuple. The title of a position is its name; a config or a filter has the method's before it.
function request(method, all) {
  const items = method.params.map(({ name, schema }) => titled(plain(schema, all) ? name : title(method.name) + title(name), schema))
  const minItems = method.params.filter((p) => p.required).length
  const params = items.length ? { type: 'array', items, minItems, maxItems: items.length } : { type: 'array', maxItems: 0 }
  const [{ description, params: values }] = method.examples
  const call = { jsonrpc: '2.0', id: 1, method: method.name, ...(values.length ? { params: values.map((p) => p.value) } : {}) }
  return [object(title(method.name), { jsonrpc: VERSION, id: ID, method: { type: 'string', const: method.name }, params }, minItems ? [] : ['params']), { ...(description ? { summary: description } : {}), payload: call }]
}

// The schemas a document reaches, by name.
function reached(node, all, found = {}) {
  for (const [, name] of JSON.stringify(node).matchAll(/"#\/components\/schemas\/([^"]+)"/g)) {
    if (found[name]) continue
    if (!all[name]) throw new Error(`no schema named ${name}`)
    found[name] = all[name]
    reached(all[name], all, found)
  }
  return found
}

export function build(openrpc = json('openrpc.json'), examples = json('examples.json')) {
  const messages = {}, operations = {}, all = openrpc.components.schemas
  const channel = { $ref: '#/channels/socket' }
  const refer = (...names) => names.map((name) => ({ $ref: `#/channels/socket/messages/${name}` }))
  const host = new Set()

  for (const method of openrpc.methods.filter((m) => m['x-notification'])) {
    const { name } = method, pushed = method['x-notification']
    const unsubscribe = openrpc.methods.find((m) => m.name === name.replace(/Subscribe$/, 'Unsubscribe'))
    const frame = examples[pushed.method]
    if (!SUMMARY[name]) throw new Error(`${name}: no summary`)
    if (frame === undefined) throw new Error(`${pushed.method}: no example in examples.json`)
    host.add(method.servers[0].url)

    messages[name] = message(name, SUMMARY[name], ...request(method, all))
    messages[unsubscribe.name] = message(unsubscribe.name, `Ends a subscription of ${name}.`, ...request(unsubscribe, all))
    messages[pushed.method] = message(
      pushed.method,
      `The frame ${name} pushes.`,
      object(`${title(pushed.method)}Frame`, { jsonrpc: VERSION, method: { type: 'string', const: pushed.method }, params: object(`${title(pushed.method)}Params`, { subscription: { type: 'integer' }, result: pushed.result.type === 'object' ? titled(`${title(pushed.method)}Result`, pushed.result) : pushed.result }) }),
      { payload: { jsonrpc: '2.0', method: pushed.method, params: { subscription: 719, result: frame } } },
    )

    operations[name] = { action: 'send', channel, description: SUMMARY[name], messages: refer(name), reply: { channel, messages: refer('subscribed', 'error') } }
    operations[unsubscribe.name] = { action: 'send', channel, description: `Ends a subscription of ${name}.`, messages: refer(unsubscribe.name), reply: { channel, messages: refer('unsubscribed', 'error') } }
    operations[pushed.method] = { action: 'receive', channel, description: `The frame ${name} pushes.`, messages: refer(pushed.method) }
  }

  messages.subscribed = message('subscribed', 'The subscription id. It always comes before the first notification that carries it.',
    object('Subscribed', { jsonrpc: VERSION, result: { type: 'integer' }, id: ID }), { payload: { jsonrpc: '2.0', result: 719, id: 1 } })
  messages.unsubscribed = message('unsubscribed', 'true when the subscription ended, false for an id this socket does not hold. signatureUnsubscribe answers an error for such an id.',
    object('Unsubscribed', { jsonrpc: VERSION, result: { type: 'boolean' }, id: ID }), { payload: { jsonrpc: '2.0', result: true, id: 1 } })
  messages.error = message('error', 'A refusal. Read error.data.reason first where it is present, then the code.',
    object('ErrorReply', {
      jsonrpc: VERSION,
      error: object('ErrorDetail', { code: { type: 'integer' }, message: { type: 'string' }, data: object('ErrorData', { reason: { type: 'string' }, retryable: { type: 'boolean' }, retryAfterMs: { type: 'integer' } }, ['reason', 'retryable', 'retryAfterMs']) }, ['data']),
      id: { type: [...ID.type, 'null'] },
    }), { payload: { jsonrpc: '2.0', error: { code: -32010, message: 'filter not in v1 coverage; request provisioning', data: { reason: 'PROGRAM_NOT_PROVISIONED', retryable: false } }, id: 1 } },
    '-32005: wait retryAfterMs, or 1 to 5 seconds where it is not given, and send it again; when a cap is reached (SLOT_CAP_EXCEEDED, or all price streams in use) end a subscription first. -32002: the credits are used up. -32001: the key may not do this. -32050: the account has no quote plan with price streams. -32010: the program is outside the coverage. -32601: the socket does not serve the method. -32602: the params are wrong; from signatureUnsubscribe it says that the subscription is already over, which is no fault. -32600: the frame is not a request; its id comes back null when it could not be read.')

  if (host.size !== 1) throw new Error('the subscriptions do not share one server')
  const url = new URL([...host][0])
  return {
    asyncapi: '3.0.0',
    info: {
      title: 'carbium services WebSocket',
      version: openrpc.info.version,
      description: "The WebSocket subscriptions at services.carbium.sh: JSON-RPC 2.0 over one socket. This document describes your client: an operation with action send is a request you send, one with action receive is a frame you get. Wait for each subscribe's reply: its result is the subscription id, and every notification names that id in params.subscription. An id lives as long as its connection, and nothing is replayed after a reconnect. Coverage, limits, handshake refusals and close codes are in the guide.",
      contact: openrpc.info.contact,
      license: openrpc.info.license,
      externalDocs: GUIDE,
      ...(openrpc.info['x-sdk-commit'] ? { 'x-sdk-commit': openrpc.info['x-sdk-commit'] } : {}),
    },
    defaultContentType: 'application/json',
    servers: { mainnet: { host: url.host, protocol: url.protocol.slice(0, -1), security: [{ $ref: '#/components/securitySchemes/header' }, { $ref: '#/components/securitySchemes/subprotocol' }, { $ref: '#/components/securitySchemes/query' }], bindings: { ws: {} } } },
    channels: {
      socket: {
        address: '/',
        servers: [{ $ref: '#/servers/mainnet' }],
        messages: Object.fromEntries(Object.keys(messages).map((name) => [name, { $ref: `#/components/messages/${name}` }])),
        bindings: { ws: { method: 'GET' } },
      },
    },
    operations,
    components: {
      securitySchemes: {
        header: { type: 'httpApiKey', in: 'header', name: 'x-api-key', description: 'Your service key, from any client that can set headers.' },
        subprotocol: { type: 'httpApiKey', in: 'header', name: 'Sec-WebSocket-Protocol', description: 'For a browser, which cannot set headers: offer two subprotocols, carbium and api-key.<KEY>, with the key last. The server answers with carbium.' },
        query: { type: 'httpApiKey', in: 'query', name: 'api-key', description: 'For a client that takes only a URL, such as web3.js or Kit: wss://services.carbium.sh/?api-key=<KEY>. A URL lands in logs, so prefer one of the other two.' },
      },
      messages,
      schemas: Object.fromEntries(Object.entries(retitled(reached(messages, all), all)).sort(([a], [b]) => a.localeCompare(b))),
    },
  }
}

// An account that pays no rent has the largest u64 as its rentEpoch, which a JavaScript number cannot hold: the file
// gives it as the socket sends it.
export const print = (doc) => JSON.stringify(doc, null, 1).replace(/\b18446744073709552000\b/g, '18446744073709551615') + '\n'

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const doc = build()
  writeFileSync(join(root, 'asyncapi.json'), print(doc))
  console.log(`asyncapi.json: ${Object.keys(doc.operations).length} operations, ${Object.keys(doc.components.messages).length} messages, ${Object.keys(doc.components.schemas).length} schemas`)
}
