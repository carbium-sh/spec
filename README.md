# Carbium spec

Machine-readable descriptions of the JSON-RPC methods and WebSocket subscriptions served at `services.carbium.sh`.

Get a free key at [carbium.sh](https://carbium.sh). [API docs](https://carbium.sh/docs) | [SDKs and tools](https://carbium.sh/sdk) | [Plans](https://carbium.sh/pricing.md)

| File | What it holds |
|---|---|
| [openrpc.json](openrpc.json) | An OpenRPC 1.4 document: every RPC, DAS and quote method, and every WebSocket subscription with its unsubscribe. Each method has its params, its result and one example. |
| [asyncapi.json](asyncapi.json) | An AsyncAPI 3.0 document: the nine WebSocket subscriptions, each with its subscribe, its unsubscribe and the frame it pushes, every message with an example. |
| [served.json](served.json) | The names of everything the services serve: methods, subscriptions, Carbon Stream filters and calls, DCA and token routes. |
| [examples.json](examples.json) | One example params value per method, and one example frame per subscription. A value in angle brackets is a placeholder to replace. |
| [carbium.postman_collection.json](carbium.postman_collection.json) | A Postman collection: one request per RPC, DAS and quote method, and one per account API call. |
| [openapi.json](openapi.json) | A copy of the account API description served at [carbium.sh/openapi.json](https://carbium.sh/openapi.json), which the collection is built from. |
| [quotes.proto](proto/carbium/quotes/v1/quotes.proto) | The gRPC contract of quote, swap, prices and health at `services.carbium.sh` (ports 443 and 2053), a copy of the file served at [carbium.sh](https://carbium.sh/proto/carbium/quotes/v1/quotes.proto). |
| [quotes-cases.json](quotes-cases.json) | Test cases for a client that speaks both: a JSON-RPC call as its gRPC message, a gRPC answer or refusal as its JSON-RPC one. |

## Use it

The raw files:

```
https://raw.githubusercontent.com/carbium-sh/spec/main/openrpc.json
https://raw.githubusercontent.com/carbium-sh/spec/main/asyncapi.json
```

For types of the JSON-RPC methods take one of [our SDKs](https://carbium.sh/sdk): TypeScript, Python, Rust or Go. An AsyncAPI tool makes
types from `asyncapi.json`, and an OpenAPI tool types or a client from `openapi.json`.

How to read a method:

- `paramStructure` is `by-position` for the Solana methods, which take a JSON array, and `by-name` for the methods that take one object.
- `x-batch` says whether the method may share a JSON-RPC batch: `any`, `das` (only with other DAS methods) or `never`.
- `x-permit` marks the heavier reads. A batch holds at most two of them.
- A WebSocket method names its own server, `wss://services.carbium.sh`, and `x-notification` describes the frame it pushes.

`asyncapi.json` describes your client: an operation with `action: send` is a request you send, one with `action: receive` is a frame you get.

In Postman, import `carbium.postman_collection.json`. Put `serviceKey` (a `c_serv_` key, for the JSON-RPC folder) and `accountKey` (a `c_acct_` key, for the account API folder) in a Postman environment as current values, so a key does not leave with an exported collection. The file ships with both empty. Each JSON-RPC request has a test that reads the answer, because an unknown method also answers 200. Values in angle brackets are placeholders. Do not run the whole collection: the folder "Changes the account" creates and removes keys and webhooks, and some JSON-RPC calls cost many credits. The WebSocket subscriptions are in `openrpc.json` and `asyncapi.json`.

Carbon Stream is Yellowstone gRPC: use the upstream Yellowstone proto, and see `served.json` for the filters and calls it serves. The full reference is [carbium.sh/docs](https://carbium.sh/docs).

In `quotes-cases.json`, `message` is the message in proto3 JSON and `message_b64` its bytes: compare decoded messages, not bytes, and numbers as numbers (`0` is `0.0`). A row of `requests` with `http: true` does not fit the contract and goes to the JSON-RPC endpoint as it is; with `batch: true` its body is a list that holds this one call. A row without `params` is a call without them. In `refusals`, `details_b64` is the `grpc-status-details-bin` trailer, and `http_status`, `headers` and `error` are what the JSON-RPC caller reads. In `no_details`, `http_status` is null where nobody answered: treat it as a lost connection.

## Build it

`openrpc.json` is generated from the types of the TypeScript SDK, and `asyncapi.json` from `openrpc.json`. Rebuild it when they change. `pnpm build` reads them from a carbium-js checkout at `../carbium-js` and records that checkout's commit in `info.x-sdk-commit`, so the checkout must be at the commit you mean to name.

```bash
pnpm install --ignore-scripts
pnpm build        # openrpc.json from ../carbium-js, then asyncapi.json, the Postman collection and quotes-cases.json
node --test
```

The tests check that the document is valid OpenRPC, that it lists exactly the names in `served.json`, that each method's example params fit their schemas, that no schema name depends on where the build ran, and one wording rule for our own text. For `asyncapi.json` they check that it fits the official AsyncAPI 3.0.0 schema, that it is exactly what the builder writes, that it has three operations per served subscription, and that every example fits its message. For the collection they check that it is exactly what the builder writes, that it has one request per served method and per account API operation, that every call that changes the account sits in its own folder, that no key ships in it, and that every JSON-RPC request passes in the Postman runtime against a local stand-in server.

For `quotes-cases.json` they check that it is exactly what `scripts/build-quotes-cases.mjs` writes, that every message and refusal decodes back to what its row says, that one refusal is byte for byte the one the service sent, and that every field has a row.

CI also rebuilds the three files made from the SDK, from the commit named in `info.x-sdk-commit` and fails if they differ from the committed ones. A daily run compares `openapi.json` and `quotes.proto` with the files carbium.sh serves and runs both live checks; when it fails it opens an issue here.

The live check calls each HTTPS method in `openrpc.json` once and checks the answer against that method's result schema. A 503 whose `Retry-After` is a number of seconds is asked again after that wait (1 to 30 seconds), up to four asks per call. It skips five methods that send, need a transaction or scan heavily, and the swap call only builds an unsigned transaction for a public address. Run it with `CARBIUM_KEY=<your c_serv_ key> node scripts/live-check.mjs`: it makes one call a second and prints a line for each call that did not match. It exits 0 only when every call matched, 1 on a mismatch or a method the services do not serve, and 3 when any call is still UNREAD after its one retry. UNREAD means the call was refused (a rate limit, no credits, a server error or a JSON-RPC error), timed out, or waited on a value an earlier call did not give, so its shape was not checked.

`CARBIUM_KEY=<your c_serv_ key> node scripts/live-sockets.mjs` does the same for the subscriptions, with the same exit codes: it opens one socket, takes one frame of each, a whole block among them, and checks the reply, the frame and the unsubscribe's reply against `asyncapi.json`. What stays unread is tried once more on a new socket. The key needs the ws and quote scopes, and the plan price streams.

## More from Carbium

| | |
|---|---|
| [Cookbook](https://github.com/carbium-sh/cookbook) | One task per recipe, in TypeScript, Python, Rust and Go |
| [Starters](https://github.com/carbium-sh/starters) | Six projects: `npm create carbium-app@latest my-app` |
| [Agent skills](https://github.com/carbium-sh/skills) | For Claude Code, Cursor, Codex and others: `npx skills add carbium-sh/skills` |
| [MCP server](https://carbium.sh/sdk/mcp) | `npx -y @carbium/mcp` |
| [API docs](https://carbium.sh/docs) | Every method with its limits and errors |

## License

MIT
