#!/usr/bin/env node
// Builds quotes-cases.json: what a JSON-RPC call of quote, swap, prices and health is as a gRPC call of quotes.proto,
// and what a gRPC answer or refusal is as a JSON-RPC one. Clients that offer both are tested against these rows. Each
// row says both sides by hand; only the bytes are made here, from the message in proto3 JSON form.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import protobuf from 'protobufjs'
import protojson from 'protobufjs/ext/protojson.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const contract = protobuf.parse(readFileSync(join(root, 'proto/carbium/quotes/v1/quotes.proto'), 'utf8')).root.resolveAll()
const quotes = (name) => contract.lookupType(`carbium.quotes.v1.${name}`)

// google.rpc.Status and google.rpc.RetryInfo, field for field as Google publishes them, with a detail's bytes left as they are.
const rpc = protobuf.parse(`syntax = "proto3";
  message Status { int32 code = 1; string message = 2; repeated Detail details = 3; }
  message Detail { string type_url = 1; bytes value = 2; }
  message RetryInfo { Delay retry_delay = 1; }
  message Delay { int64 seconds = 1; int32 nanos = 2; }`).root.resolveAll()
export const types = { Status: rpc.lookupType('Status'), RetryInfo: rpc.lookupType('RetryInfo') }

const b64 = (type, message) => Buffer.from(type.encode(protojson.fromJson(type, message)).finish()).toString('base64')

const SOL = 'So11111111111111111111111111111111111111112'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN'
const WALLET = '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9'
const QUOTE_ID = 'fe758a4b89d836cb69d42a2c5bd3ae05'
const BLOCKHASH = 'GuwWrxikCLwSpEJuhxMkSqDqZNPzXgh3e2Q28WQGswkd'
const MAX = '18446744073709551615' // the largest amount a message holds
const PAST_DOUBLE = '9007199254740993' // the first whole number a JavaScript number cannot hold

const ASK = { src_mint: SOL, dst_mint: USDC, amount_in: '10000000', slippage_bps: 50 }
const BUILD = { quote_id: QUOTE_ID, user_pubkey: WALLET }
const without = (object, ...names) => Object.fromEntries(Object.entries(object).filter(([name]) => !names.includes(name)))
// A row takes a field away by giving it as undefined.
const set = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined))

// ---- requests: a call that fits the contract goes over gRPC, any other goes over HTTP as it is ----

const CALL = { quote: 'Quote', swap: 'Swap', prices: 'Prices', health: 'Health' }
const grpc = (name, method, params, message) => ({ name, method, ...set({ params }), call: CALL[method], message, message_b64: b64(quotes(`${CALL[method]}Request`), message) })
const http = (name, method, params, more) => ({ name, method, params, ...more, http: true })

const askMessage = { srcMint: SOL, dstMint: USDC, amountIn: '10000000', slippageBps: 50 }
const buildMessage = { quoteId: QUOTE_ID, userPubkey: WALLET }
// One changed or added param, on both sides.
const quote = (name, params, message) => grpc(name, 'quote', { ...ASK, ...params }, { ...askMessage, ...message })
const swap = (name, params, message) => grpc(name, 'swap', { ...BUILD, ...params }, { ...buildMessage, ...message })
const httpQuote = (name, params) => http(name, 'quote', { ...ASK, ...params })
const httpSwap = (name, params) => http(name, 'swap', { ...BUILD, ...params })

const requests = () => [
  quote('quote: the four required params'),
  grpc('quote: params as a list of one object', 'quote', [ASK], askMessage),
  quote('quote: every param', {
    dex: ['o-whirlpool', 'r-clmm'], txVersion: 1, swapTag: 0, maxAccounts: 40, integrator_fee_bps: 50, integrator_fee_account: WALLET, user_pubkey: WALLET, usd: true, xmm: 1,
  }, {
    dex: ['o-whirlpool', 'r-clmm'], txVersion: 1, swapTag: 0, maxAccounts: '40', integratorFeeBps: 50, integratorFeeAccount: WALLET, userPubkey: WALLET, usd: true, xmm: 1,
  }),
  quote('quote: every small number at its smallest is sent as set', { slippage_bps: 0, txVersion: 0, swapTag: 0, maxAccounts: 0, integrator_fee_bps: 0, integrator_fee_account: WALLET, xmm: 0 }, { slippageBps: 0, txVersion: 0, swapTag: 0, maxAccounts: '0', integratorFeeBps: 0, integratorFeeAccount: WALLET, xmm: 0 }),
  quote('quote: every small number at its largest', { slippage_bps: 5000, txVersion: 1, swapTag: 1, maxAccounts: 9007199254740991, integrator_fee_bps: 5000, integrator_fee_account: WALLET, xmm: 1 }, { slippageBps: 5000, txVersion: 1, swapTag: 1, maxAccounts: '9007199254740991', integratorFeeBps: 5000, integratorFeeAccount: WALLET, xmm: 1 }),
  quote('quote: amount 1 as a number', { amount_in: 1 }, { amountIn: '1' }),
  quote('quote: amount 1 as text', { amount_in: '1' }, { amountIn: '1' }),
  quote('quote: the largest amount every JSON reader keeps as a number', { amount_in: 9007199254740991 }, { amountIn: '9007199254740991' }),
  quote('quote: amount past 2^53 as text', { amount_in: PAST_DOUBLE }, { amountIn: PAST_DOUBLE }),
  quote('quote: the largest amount as text', { amount_in: MAX }, { amountIn: MAX }),
  ...['50', '0', '5000'].map((bps) => quote(`quote: integrator_fee_bps "${bps}" as text`, { integrator_fee_bps: bps, integrator_fee_account: WALLET }, { integratorFeeBps: Number(bps), integratorFeeAccount: WALLET })),
  quote('quote: dex as text', { dex: 'o-whirlpool' }, { dex: ['o-whirlpool'] }),
  quote('quote: dex as a list of one', { dex: ['o-whirlpool'] }, { dex: ['o-whirlpool'] }),
  quote('quote: usd false', { usd: false }),
  swap('swap: the two required params'),
  grpc('swap: params as a list of one object', 'swap', [BUILD], buildMessage),
  swap('swap: every param', { compute_unit_price_micro_lamports: 10000, fee_payer: WALLET }, { computeUnitPriceMicroLamports: '10000', feePayer: WALLET }),
  swap('swap: price 0 is a price and is sent as set', { compute_unit_price_micro_lamports: 0 }, { computeUnitPriceMicroLamports: '0' }),
  swap('swap: the largest price', { compute_unit_price_micro_lamports: 300000 }, { computeUnitPriceMicroLamports: '300000' }),
  grpc('prices: two mints', 'prices', { mints: [SOL, USDC] }, { mints: [SOL, USDC] }),
  grpc('prices: params as a list of one object', 'prices', [{ mints: [SOL] }], { mints: [SOL] }),
  grpc('prices: without params, the whole table', 'prices', undefined, {}),
  grpc('prices: empty params, the whole table', 'prices', {}, {}),
  grpc('health: without params', 'health', undefined, {}),
  grpc('health: empty params', 'health', {}, {}),

  ...Object.keys(ASK).map((name) => http(`quote: without ${name}`, 'quote', without(ASK, name))),
  ...Object.keys(BUILD).map((name) => http(`swap: without ${name}`, 'swap', without(BUILD, name))),
  ...[
    ['0', 0], ['"0"', '0'], ['"007"', '007'], ['1.5', 1.5], ['"1.5"', '1.5'], ['-1', -1], ['"-1"', '-1'], ['"+1"', '+1'], ['"1e6"', '1e6'], ['""', ''], ['" 1"', ' 1'],
    ['"1" and a line end', '1\n'], ['digits of another script', '\u0661\u0662'], ['one past the largest', '18446744073709551616'], ['past the largest, as a number', 2 ** 64], ['true', true], ['an object', {}], ['null', null],
  ].map(([what, amount_in]) => httpQuote(`quote: amount ${what}`, { amount_in })),
  ...[['50.7', 50.7], ['-1', -1], ['5001', 5001], ['"50"', '50'], ['true', true], ['null', null]].map(([what, slippage_bps]) => httpQuote(`quote: slippage ${what}`, { slippage_bps })),
  httpQuote('quote: an empty mint', { src_mint: '' }),
  httpQuote('quote: a mint that is no text', { dst_mint: 5 }),
  httpQuote('quote: an empty dex list', { dex: [] }),
  httpQuote('quote: dex null', { dex: null }),
  httpQuote('quote: a dex list with a number in it', { dex: ['o-whirlpool', 1] }),
  httpQuote('quote: dex an object', { dex: { label: 'o-whirlpool' } }),
  httpQuote('quote: usd null', { usd: null }),
  httpQuote('quote: usd as text', { usd: 'true' }),
  httpQuote('quote: usd 1', { usd: 1 }),
  httpQuote('quote: txVersion 2', { txVersion: 2 }),
  httpQuote('quote: txVersion true', { txVersion: true }),
  httpQuote('quote: swapTag as text', { swapTag: '1' }),
  httpQuote('quote: xmm -1', { xmm: -1 }),
  httpQuote('quote: maxAccounts -1', { maxAccounts: -1 }),
  httpQuote('quote: maxAccounts 1.5', { maxAccounts: 1.5 }),
  ...['007', '5001', '1.5', '', ' 25'].map((bps) => httpQuote(`quote: integrator_fee_bps "${bps}"`, { integrator_fee_bps: bps, integrator_fee_account: WALLET })),
  httpQuote('quote: integrator_fee_bps 5001', { integrator_fee_bps: 5001, integrator_fee_account: WALLET }),
  httpQuote('quote: an empty integrator_fee_account', { integrator_fee_bps: 50, integrator_fee_account: '' }),
  httpQuote('quote: user_pubkey null', { user_pubkey: null }),
  httpQuote('quote: the older name dexes', { dexes: ['o-whirlpool'] }),
  httpQuote('quote: the older name fee_bps', { fee_bps: 50, integrator_fee_account: WALLET }),
  httpQuote('quote: the older name treasury', { integrator_fee_bps: 50, treasury: WALLET }),
  httpQuote("quote: a name in the message's spelling, tx_version", { tx_version: 1 }),
  httpQuote('quote: an unknown name', { newWord: 'a' }),
  http('quote: params as a list of two objects', 'quote', [ASK, ASK]),
  http('quote: params as an empty list', 'quote', []),
  http('quote: a batch', 'quote', ASK, { batch: true }),
  httpSwap('swap: an empty quote_id', { quote_id: '' }),
  httpSwap('swap: a user_pubkey that is no text', { user_pubkey: 5 }),
  httpSwap('swap: price as text', { compute_unit_price_micro_lamports: '10000' }),
  httpSwap('swap: price 300001', { compute_unit_price_micro_lamports: 300001 }),
  httpSwap('swap: price -1', { compute_unit_price_micro_lamports: -1 }),
  httpSwap('swap: price 0.5', { compute_unit_price_micro_lamports: 0.5 }),
  httpSwap('swap: price null', { compute_unit_price_micro_lamports: null }),
  httpSwap('swap: an unknown name', { newWord: 'a' }),
  http('prices: an empty mints list', 'prices', { mints: [] }),
  http('prices: mints null', 'prices', { mints: null }),
  http('prices: mints as text', 'prices', { mints: SOL }),
  http('prices: a mints list with null in it', 'prices', { mints: [SOL, null] }),
  http('prices: an unknown name', 'prices', { mints: [SOL], newWord: 'a' }),
  http('health: an unknown name', 'health', { newWord: 'a' }),
]

// ---- answers: a message as the result JSON-RPC gives ----

const answer = (name, method, params, message, result) => ({ name, method, ...set({ params }), message: set(message), message_b64: b64(quotes(`${CALL[method]}Response`), set(message)), result: set(result) })

const FEE = { amount: '5000', feeBps: 5, mint: SOL }
const leg = (ammKey, label, inAmount, outAmount, inputMint = SOL, outputMint = USDC) => ({ ammKey, label, inputMint, outputMint, inAmount, outAmount })
const WHIRLPOOL = 'Esvfxt3jMDdtTZqLF1fqRhDjzM8Bpr7fZxJMrK69PB7e'
const DLMM = 'HTvjzsfX3yU6BUodCjZ5vZkUrAxMDTrBs3CJaq43ashR'
// A quote's fields but its route are written alike on both sides. The first stage of a route is hop 0, which a message leaves out.
const both = { srcAmountIn: '10000000', destAmountOut: '609010', minAmountOut: '605964', slippageBps: 50, swapMode: 'BaseIn', inputMint: SOL, outputMint: USDC }
const one = leg(WHIRLPOOL, 'o-whirlpool', '9995000', '609010')
const route = (swapInfo) => [{ routePlan: [{ percent: '100', swapInfo }] }, { routePlan: [{ hop: 0, percent: '100', swapInfo }] }]
const quoted = (name, params, { swapInfo = one, message = {}, result = {}, ...same } = {}) => {
  const [sent, shown] = route(swapInfo)
  const shared = { ...both, quoteId: QUOTE_ID, platformFee: FEE, ...same }
  return answer(name, 'quote', { ...ASK, ...params }, { ...shared, ...sent, ...message }, { ...shared, ...shown, ...result })
}

const TRANSACTION = 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQACCUjAG1BZAFRV2dywxrzs3LT7Wy6rwamoK1c5K6qkDwTmCT1p4ivIEqjuqFkrrhGF6H6wBi5sthxAiYyCg1raOSfzF4O+Trj2yax22N0zXqhfoWbC4vqWwgK/53XGRyi928AgiGJ8CC8kx/6PI0/uJdk08p+Va7OPTp0RZXgOumCswepJiZgc5SZ7QdzSV/HbXvPkvNjVp978wzOA9G2u2A/exN5EZPC5fF7Dn+SK+CEsx3/tGVLagUl0jVROYkvrAOPYDePOozIQin2+LX5GLU0EufPLuQnjxxFPt47h2irZAwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAAAJLjP2S0F4ItQjo/kvn7jqovKnL32QrMffiadloFCOluxvJWc6Jev5CqNpQMQVCaE+kIJFTimLBuFp0em/g4JaAwcABQI15QIABwAJA9O6AQAAAAAACBwAAgoREBERCQAPCgwCDgUNAQQDBhILABMQBQwRPQKAlpgAAAAAAAw/CQAAAAAAAAABAAAACgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAGQAAAEBAQEFAAECMEFQIYymZfnGSEGp42eEGeAmL6x8AqnUAzR0orJ/VrYEBAUuBgQAAQ0DEQk0G0tCrrm1xDTWe2fef/RDgBkzeQr7piZIE2Ar3hIDMldLAA=='
const built = { transaction: 'AQI=', blockhash: BLOCKHASH, minAmountOut: '605964', computeUnitLimit: 189749, priorityFeeLamports: '21511' }
const swapped = (name, { message = {}, result = {}, ...same } = {}) => answer(name, 'swap', BUILD, { ...built, lastValidBlockHeight: '464699202', ...same, ...message }, { ...built, lastValidBlockHeight: 464699202, rentLamports: null, ataCreates: 0, ...same, ...result })

const answers = () => [
  quoted('quote: usd not asked'),
  quoted('quote: usd false', { usd: false }),
  quoted('quote: usd asked', { usd: true }, { srcAmountUsd: 0.60895124, dstAmountUsd: 0.60901 }),
  quoted('quote: usd asked, no price for what goes out', { usd: true }, { srcAmountUsd: 0.60895124, result: { dstAmountUsd: null } }),
  quoted('quote: usd asked, no price for what goes in', { usd: true }, { dstAmountUsd: 0.60901, result: { srcAmountUsd: null } }),
  quoted('quote: usd asked, no price for either side', { usd: true }, { result: { srcAmountUsd: null, dstAmountUsd: null } }),
  quoted('quote: usd asked, a value of 0 is no missing one', { usd: true }, { srcAmountUsd: 0, dstAmountUsd: 0 }),
  quoted('quote: usd asked, usd_unavailable', { usd: true }, { usdUnavailable: true }),
  quoted('quote: partial', { amount_in: PAST_DOUBLE }, { srcAmountIn: '9700000000', destAmountOut: '590739700', minAmountOut: '587786001', partial: true, requestedAmountIn: PAST_DOUBLE, platformFee: { amount: '4850000', feeBps: 5, mint: SOL }, swapInfo: leg(WHIRLPOOL, 'o-whirlpool', '9695150000', '590739700') }),
  quoted('quote: no platform fee', {}, { platformFee: undefined, swapInfo: leg(WHIRLPOOL, 'o-whirlpool', '10000000', '609010') }),
  quoted('quote: fee_skipped', { user_pubkey: WALLET }, { platformFee: undefined, feeSkipped: 'waived', swapInfo: leg(WHIRLPOOL, 'o-whirlpool', '10000000', '609010') }),
  quoted('quote: an integrator fee', { integrator_fee_bps: 50, integrator_fee_account: WALLET }, { integratorFee: { amount: '50000', feeBps: 50, mint: SOL, account: WALLET }, swapInfo: leg(WHIRLPOOL, 'o-whirlpool', '9945000', '609010') }),
  quoted('quote: zeros of a fee and a floor are written', { amount_in: 1999, slippage_bps: 5000, integrator_fee_bps: 1, integrator_fee_account: WALLET }, {
    srcAmountIn: '1999', destAmountOut: '1', slippageBps: 5000, platformFee: undefined, swapInfo: leg(WHIRLPOOL, 'o-whirlpool', '1999', '1'),
    message: { minAmountOut: undefined, integratorFee: { feeBps: 1, mint: SOL, account: WALLET } },
    result: { minAmountOut: '0', integratorFee: { amount: '0', feeBps: 1, mint: SOL, account: WALLET } },
  }),
  quoted('quote: several legs, hop 0 and 1', {}, {
    destAmountOut: '609000', minAmountOut: '605955',
    message: { routePlan: [{ percent: '60', swapInfo: leg(WHIRLPOOL, 'o-whirlpool', '5997000', '1500000', SOL, JUP) }, { percent: '40', swapInfo: leg(DLMM, 'm-dlmm', '3998000', '1000000', SOL, JUP) }, { hop: 1, percent: '100', swapInfo: leg(DLMM, 'm-dlmm', '2500000', '609000', JUP) }] },
    result: { routePlan: [{ hop: 0, percent: '60', swapInfo: leg(WHIRLPOOL, 'o-whirlpool', '5997000', '1500000', SOL, JUP) }, { hop: 0, percent: '40', swapInfo: leg(DLMM, 'm-dlmm', '3998000', '1000000', SOL, JUP) }, { hop: 1, percent: '100', swapInfo: leg(DLMM, 'm-dlmm', '2500000', '609000', JUP) }] },
  }),
  quoted('quote: amounts past 2^53, slippage 0', { amount_in: MAX, slippage_bps: 0 }, { srcAmountIn: MAX, destAmountOut: PAST_DOUBLE, minAmountOut: PAST_DOUBLE, platformFee: undefined, swapInfo: leg(WHIRLPOOL, 'o-whirlpool', MAX, PAST_DOUBLE), message: { slippageBps: undefined }, result: { slippageBps: 0 } }),
  quoted('quote: tx_version', { txVersion: 1 }, { txVersion: 1 }),
  quoted('quote: swap_tag', { swapTag: 1 }, { swapTag: 1 }),
  quoted('quote: no quote_id', {}, { quoteId: undefined }),

  swapped('swap: rent set, a real transaction', { transaction: TRANSACTION, rentLamports: '754475', ataCreates: 1 }),
  swapped('swap: rent unset, no accounts to create'),
  swapped('swap: rent 0 is no missing one', { rentLamports: '0' }),
  swapped('swap: priority fee 0', { message: { priorityFeeLamports: undefined }, result: { priorityFeeLamports: '0' } }),
  swapped('swap: bytes whose base64 has + and / and no padding', { transaction: '+/+/' }),
  swapped('swap: route_rerouted with dead_pool', { routeRerouted: { why: 'pool_state_missing', deadPool: WHIRLPOOL, quotedOut: '609010', reroutedOut: '608900', floor: '605964' } }),
  swapped('swap: route_rerouted without dead_pool', { routeRerouted: { why: 'transaction_too_large', quotedOut: PAST_DOUBLE, reroutedOut: '9007199254740992', floor: '9007199254740991' } }),
  swapped('swap: every other optional field', { rentLamports: '754475', ataCreates: 1, txVersion: 1, swapTag: 1, feePayer: WALLET, gaslessAdvanceLamports: '2039280', gaslessReimburseLamports: '2100000', feeSkipped: 'no_sol' }),

  answer('prices: two mints', 'prices', { mints: [SOL, USDC] },
    { solUsd: 60.945198, builtUnix: '1798396772', priced: '9917', stale: '69', noroute: '448', total: '9986', rows: [{ mint: USDC, priceUsd: 1, tvlUsd: 35149371, quoteMint: SOL }, { mint: SOL, priceUsd: 60.95, tvlUsd: 310706106, quoteMint: USDC }] },
    { solUsd: 60.945198, builtUnix: 1798396772, priced: 9917, stale: 69, noroute: 448, total: 9986, rows: [[USDC, 1, 35149371, SOL], [SOL, 60.95, 310706106, USDC]] }),
  answer('prices: a row without a price, with tvl 0', 'prices', undefined,
    { solUsd: 60.945198, builtUnix: '1798396772', priced: '1', total: '2', rows: [{ mint: JUP, priceUsd: 0.0000069355, tvlUsd: 5798.25, quoteMint: SOL }, { mint: WHIRLPOOL, quoteMint: SOL }] },
    { solUsd: 60.945198, builtUnix: 1798396772, priced: 1, stale: 0, noroute: 0, total: 2, rows: [[JUP, 0.0000069355, 5798.25, SOL], [WHIRLPOOL, null, 0, SOL]] }),
  answer('prices: no row', 'prices', { mints: [WALLET] },
    { solUsd: 60.945198, builtUnix: '1798396772', priced: '9917', stale: '69', noroute: '448', total: '9986' },
    { solUsd: 60.945198, builtUnix: 1798396772, priced: 9917, stale: 69, noroute: 448, total: 9986, rows: [] }),

  answer('health: served', 'health', undefined,
    { ok: true, quoteUpstream: true, canBuild: true, families: ['o-whirlpool', 'r-clmm'], poolStore: true, chainRpc: true, priced: '9917', total: '9986', stale: '69', tableAgeSecs: '7', quoteRefusalRatio: 0.0123 },
    { ok: true, quoteUpstream: true, canBuild: true, families: ['o-whirlpool', 'r-clmm'], poolStore: true, chainRpc: true, priced: 9917, total: 9986, stale: 69, tableAgeSecs: 7, quote_refusal_ratio: 0.0123 }),
  answer('health: nothing served', 'health', undefined, {},
    { ok: false, quoteUpstream: false, canBuild: false, families: [], poolStore: false, chainRpc: false, priced: 0, total: 0, stale: 0, tableAgeSecs: 0, quote_refusal_ratio: 0 }),
]

// ---- refusals: a status with its details as the error JSON-RPC gives ----

// typed: the reason, why and retryable of the QuoteError, which are not always those of error.data. wait: milliseconds,
// where the service names one. cut: the service left error.data out as too large, and the error is rebuilt from typed.
const refusal = (name, method, grpc_status, http_status, error, { typed = {}, wait, cut } = {}) => {
  const detail = { code: error.code, httpStatus: http_status, message: error.message, ...typed, ...(wait ? { retryAfterMs: String(wait) } : {}), ...(cut ? { dataCut: true } : error.data ? { dataJson: JSON.stringify(error.data) } : {}) }
  const details = [{ typeUrl: 'type.googleapis.com/carbium.quotes.v1.QuoteError', value: b64(quotes('QuoteError'), detail) }]
  if (wait) details.push({ typeUrl: 'type.googleapis.com/google.rpc.RetryInfo', value: b64(types.RetryInfo, { retryDelay: { seconds: String(Math.floor(wait / 1000)), nanos: (wait % 1000) * 1e6 } }) })
  const id = { 'x-request-id': '00000000000000000000000000000001' }
  return {
    name, method, grpc_status, grpc_message: error.message,
    details_b64: b64(types.Status, { code: grpc_status, message: error.message, details }),
    metadata: { ...id, ...(wait ? { 'retry-after': String(Math.ceil(wait / 1000)) } : {}) },
    http_status, headers: { ...id, ...(wait ? { 'retry-after-ms': String(wait) } : {}) },
    error,
  }
}

const [INVALID_ARGUMENT, DEADLINE_EXCEEDED, NOT_FOUND, PERMISSION_DENIED, RESOURCE_EXHAUSTED, FAILED_PRECONDITION, ABORTED, OUT_OF_RANGE, UNIMPLEMENTED, INTERNAL, UNAVAILABLE, UNAUTHENTICATED] = [3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 16]

const refusals = () => [
  refusal('no route', 'quote', NOT_FOUND, 200, { code: -32051, message: 'no route', data: { reason: 'no_landable_route', why: 'no_route_in_pinned_dex' } }, { typed: { reason: 'no_landable_route', why: 'no_route_in_pinned_dex' } }),
  refusal('no route, without data', 'quote', NOT_FOUND, 200, { code: -32051, message: 'no route' }),
  refusal('a why that is no text is in data alone', 'quote', NOT_FOUND, 200, { code: -32051, message: 'no route', data: { reason: 'no_landable_route', why: { hop: 1 } } }, { typed: { reason: 'no_landable_route' } }),
  refusal('a dust amount: data has a code and no reason', 'quote', INVALID_ARGUMENT, 400, { code: -32602, message: 'amount too small: the output rounds to nothing', data: { status: 422, code: 'dust_amount', why: 'out_within_rounding', min_out_atoms: 11, min_amount_in: 180 } }, { typed: { reason: 'dust_amount', why: 'out_within_rounding' } }),
  refusal('400 with data', 'quote', INVALID_ARGUMENT, 400, { code: -32052, message: 'dex names a venue family the quote upstream does not have', data: { known_dex: ['o-whirlpool', 'r-clmm'] } }),
  refusal('400 without data', 'quote', INVALID_ARGUMENT, 400, { code: -32602, message: 'src_mint and dst_mint must differ' }),
  refusal('more than the pool can pay', 'quote', FAILED_PRECONDITION, 200, { code: -32053, message: 'sell exceeds what the curve can pay', data: { code: 'sell_exceeds_real_sol', requested: 10, max_amount_in: 7, real_sol_reserves: 3 } }, { typed: { reason: 'sell_exceeds_real_sol' } }),
  refusal('401', 'quote', UNAUTHENTICATED, 401, { code: -32001, message: 'unknown api key', data: { reason: 'UNKNOWN_KEY', retryable: false } }, { typed: { reason: 'UNKNOWN_KEY', retryable: false } }),
  refusal('403 without the quote module', 'prices', PERMISSION_DENIED, 403, { code: -32050, message: 'module not enabled for this account', data: { reason: 'MODULE_NOT_ENABLED', retryable: false } }, { typed: { reason: 'MODULE_NOT_ENABLED', retryable: false } }),
  refusal('429 with a wait', 'quote', RESOURCE_EXHAUSTED, 429, { code: -32005, message: 'rate limit exceeded', data: { reason: 'RATE_LIMITED', retryable: true } }, { typed: { reason: 'RATE_LIMITED', retryable: true }, wait: 340 }),
  refusal('503 with a wait', 'quote', UNAVAILABLE, 503, { code: -32011, message: 'quote upstream stale', data: { reason: 'no_landable_route', why: 'graduating' } }, { typed: { reason: 'no_landable_route', why: 'graduating' }, wait: 2000 }),
  refusal('429 with a wait over one second', 'swap', RESOURCE_EXHAUSTED, 429, { code: -32005, message: 'rate limit exceeded', data: { reason: 'RATE_LIMITED', retryable: true } }, { typed: { reason: 'RATE_LIMITED', retryable: true }, wait: 1250 }),
  refusal('503 with a wait, without data', 'swap', UNAVAILABLE, 503, { code: -32086, message: 'swap upstream build failed' }, { wait: 1000 }),
  refusal('503 that ends the quote_id, with a wait before the new quote', 'swap', ABORTED, 503, { code: -32063, message: 'swap quote carries no floor' }, { wait: 1000 }),
  refusal('503 not configured, with a wait', 'quote', UNIMPLEMENTED, 503, { code: -32011, message: 'quote upstream not configured' }, { wait: 1000 }),
  refusal('a dead quote_id: data_json is empty', 'swap', ABORTED, 400, { code: -32095, message: 'swap quote_id is unknown or expired; request a new quote' }),
  refusal('504', 'quote', DEADLINE_EXCEEDED, 504, { code: -32000, message: 'gateway timeout' }, { wait: 1000 }),
  refusal('413', 'quote', OUT_OF_RANGE, 413, { code: -32600, message: 'request body exceeds the byte cap' }),
  refusal('500', 'health', INTERNAL, 500, { code: -32603, message: 'internal error' }),
  refusal('data_cut: data is rebuilt from reason, why and retryable', 'quote', NOT_FOUND, 200, { code: -32051, message: 'no route', data: { reason: 'no_landable_route', why: 'below_floor', retryable: false } }, { typed: { reason: 'no_landable_route', why: 'below_floor', retryable: false }, cut: true }),
  refusal('data_cut: a reason alone', 'quote', NOT_FOUND, 200, { code: -32051, message: 'no route', data: { reason: 'no_landable_route' } }, { typed: { reason: 'no_landable_route' }, cut: true }),
  refusal('data_cut: nothing to rebuild data from', 'quote', INVALID_ARGUMENT, 400, { code: -32052, message: 'dex names a venue family the quote upstream does not have' }, { cut: true }),
]

// ---- a status without details, by its number: an HTTP status, or null where nobody answered ----

const FINAL = { [INVALID_ARGUMENT]: 400, [PERMISSION_DENIED]: 403, [OUT_OF_RANGE]: 413, [UNIMPLEMENTED]: 501, [UNAUTHENTICATED]: 401 }
const noDetails = () => Array.from({ length: 16 }, (_, i) => ({ grpc_status: i + 1, http_status: FINAL[i + 1] ?? null }))

export const build = () => ({ requests: requests(), answers: answers(), refusals: refusals(), no_details: noDetails() })

// A row a line, so a change of one shows as one.
export const print = (cases) => `{\n${Object.entries(cases).map(([table, rows]) => ` "${table}": [\n${rows.map((row) => `  ${JSON.stringify(row)}`).join(',\n')}\n ]`).join(',\n')}\n}\n`

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cases = build()
  writeFileSync(join(root, 'quotes-cases.json'), print(cases))
  console.log(`quotes-cases.json: ${Object.entries(cases).map(([table, rows]) => `${rows.length} ${table}`).join(', ')}`)
}
