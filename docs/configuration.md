# Configuration

The Restify service server accepts configuration through Fable settings. Restify-specific options are passed in the `RestifyConfiguration` object.

## Configuration Lookup

The module checks for Restify configuration in this order:

1. `options.RestifyConfiguration` (service instantiation options)
2. `fable.settings.RestifyConfiguration` (Fable settings)
3. Empty object `{}` (default)

## Default Configuration

The module sets one default that Restify doesn't:

```javascript
{
	maxParamLength: Number.MAX_SAFE_INTEGER
}
```

This prevents Restify from truncating long URL parameters. Your `RestifyConfiguration` settings are merged on top of this default.

## Configuration Options

Any option accepted by `restify.createServer()` can be passed through `RestifyConfiguration`:

```javascript
const _Fable = new libFable({
	Product: 'MyAPIServer',
	ServicePort: 8080,
	RestifyConfiguration: {
		strictNext: true,
		maxParamLength: 500
	}
});
```

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `maxParamLength` | number | `Number.MAX_SAFE_INTEGER` | Maximum URL parameter length |
| `strictNext` | boolean | `false` | Require next() to be called in handlers |
| `name` | string | - | Server name (uses Restify default if not set) |
| `version` | string | - | API version string |
| `handleUpgrades` | boolean | `false` | Route upgrade requests through the router; see Upgrade Requests below |

## Body Parser Options

`BodyParserConfiguration` holds options for every body parser the server makes, the ones of the `*WithBodyParser` routes included. It is looked up the same way as `RestifyConfiguration`: first in the service instantiation options, then in the Fable settings. See [Body Parsing](body-parsing.md) for the options.

## Upgrade Requests

From 2.0.13 the service server refuses protocol upgrades (WebSocket, h2c) unless you ask for them. A request carrying `Connection: Upgrade` and an `Upgrade` header gets a `400 Bad Request` with `Connection: close`, and the socket is closed. The request never reaches a route handler. Each refusal is logged at info with the method, path and Upgrade value.

Before 2.0.13 nothing answered such a request. Restify forwards it to its own `upgrade` event, and by then Node has taken its own error handler off the socket. The socket hung open, and a client that reset it stopped the process with an uncaught `ECONNRESET`.

The refusal is the `UpgradeRefusal` export (`require('orator-serviceserver-restify').UpgradeRefusal`), which also carries the exact answer (`REFUSAL`) and the 5 second limit a refused socket may stay open (`LINGER_MS`). The service instance's `UpgradesRefused` is `true` when it is mounted. It:

- puts an error handler on the socket before anything else, so a reset is harmless;
- reads and discards whatever the client sends after the headers, so the socket closes as soon as the client closes its side;
- destroys the socket 5 seconds after answering if the client never closes it, even if the client keeps sending;
- closes the connection without answering when an earlier response on it is still being written, so the 400 never lands inside another response.

To serve an upgrade, listen on it yourself:

```javascript
_Fable.OratorServiceServer.server.on('upgrade', (pRequest, pSocket, pHead) =>
{
	// Hand the socket to a WebSocket library, or answer it yourself.
});
```

Listening on the http server under restify works the same way, and is the usual setup for a `ws` server in `noServer` mode:

```javascript
const libWs = require('ws');
const _WebSocketServer = new libWs.WebSocketServer({ noServer: true });
_Fable.OratorServiceServer.server.server.on('upgrade', (pRequest, pSocket, pHead) =>
{
	_WebSocketServer.handleUpgrade(pRequest, pSocket, pHead, (pWebSocket) => _WebSocketServer.emit('connection', pWebSocket, pRequest));
});
```

The refusal stands aside for any upgrade that has another listener, on the restify server or on the http server under it, so two listeners never write to one socket. It still puts its error handler on the socket. Any such listener is taken to own every upgrade, so a listener that serves only one path must answer or close the others itself (`pSocket.destroy()` is enough). The refusal counts listeners when the upgrade arrives, so keep yours registered with `on` for as long as it serves upgrades: one added with `once` or `prependOnceListener` has already removed itself by then, and the refusal would answer as well.

Setting `handleUpgrades: true` turns the refusal off. Restify then sends upgrade requests through the normal router with its own upgrade response object, whose `writeHead(code, reason)` asserts that `reason` is a string. A handler that calls `writeHead(200, { headers })` on that response throws outside every catch and stops the process, so a server with `handleUpgrades: true` must check every handler an upgrade request can reach.

## Example: JSON Configuration File

```json
{
	"Product": "MyAPIServer",
	"ProductVersion": "2.0.0",
	"ServicePort": 8080,
	"RestifyConfiguration": {
		"strictNext": true
	},
	"LogStreams": [
		{ "level": "info" }
	]
}
```
