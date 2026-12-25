# Body Parsing

The Restify service server uses Restify's built-in body parser plugin to parse incoming request bodies. There are two ways to use body parsing: per-route convenience methods and manual registration.

## Per-Route Body Parsing

The simplest approach is to use the `*WithBodyParser` convenience methods, which automatically inject the body parser middleware before your route handler:

```javascript
_Fable.Orator.serviceServer.postWithBodyParser('/api/items',
	(pRequest, pResponse, fNext) =>
	{
		// pRequest.body is already parsed
		let tmpNewItem = pRequest.body;
		pResponse.send({ created: true, item: tmpNewItem });
		return fNext();
	});

_Fable.Orator.serviceServer.putWithBodyParser('/api/items/:id',
	(pRequest, pResponse, fNext) =>
	{
		let tmpUpdatedItem = pRequest.body;
		pResponse.send({ updated: true, item: tmpUpdatedItem });
		return fNext();
	});
```

Available for all HTTP verbs: `getWithBodyParser`, `postWithBodyParser`, `putWithBodyParser`, `delWithBodyParser`, `patchWithBodyParser`, `optsWithBodyParser`, `headWithBodyParser`.

## Global Body Parsing

To parse request bodies for all routes, register the body parser as middleware:

```javascript
_Fable.Orator.serviceServer.use(_Fable.Orator.serviceServer.bodyParser());
```

## Default Body Parser Configuration

The Restify body parser is configured with these defaults:

| Option | Default | Description |
|--------|---------|-------------|
| `maxBodySize` | `0` | Maximum body size in bytes, counted as they were sent (0 = unlimited) |
| `maxUnpackedBodySize` | `16777216` | Maximum size in bytes a gzip body may unpack to (0 = unlimited); see Gzip Bodies below |
| `mapParams` | `false` | Do not map body parameters to `req.params` |
| `mapFiles` | `false` | Do not map file uploads |
| `overrideParams` | `false` | Do not override URL params with body params |
| `multiples` | `true` | Allow multiple file uploads |
| `hash` | `'sha1'` | Hash algorithm for file uploads |

Pass options to `bodyParser()` to change them for the routes that use that parser. To change them for the whole server, the `*WithBodyParser` routes included, put them in `BodyParserConfiguration` in the Fable settings:

```javascript
const _Fable = new libFable({
	Product: 'MyAPIServer',
	ServicePort: 8080,
	BodyParserConfiguration: {
		maxBodySize: 1048576,
		maxUnpackedBodySize: 8388608
	}
});
```

Options passed to `bodyParser()` win over `BodyParserConfiguration`.

## Content Types

The Restify body parser handles these content types automatically:

- `application/json` - Parsed as JSON
- `application/x-www-form-urlencoded` - Parsed as URL-encoded form data
- `multipart/form-data` - Parsed as multipart form data (file uploads)
- `text/csv`, `text/tsv` and `text/tab-separated-values` - Parsed into one object per line; see CSV Bodies below

## Gzip Bodies

A body sent with `Content-Encoding: gzip` is unpacked first and then parsed like a plain one. From 2.0.14 every such request gets exactly one answer:

| Request | Answer |
|---------|--------|
| A whole gzip body | The route runs with the parsed body |
| A body that is not gzip, is damaged or was cut off | `400` with the code `InvalidContent`, for example `Invalid gzip body: incorrect header check` |
| No body, or an empty one | The same as without the header |
| A body that unpacks to more than `maxUnpackedBodySize` | `413` with the code `PayloadTooLarge`; unpacking stops at the limit |
| A body of more than `maxBodySize` bytes as it was sent | `413` with the code `PayloadTooLarge` |

Any other `Content-Encoding` still gets a `415`. Bodies of type `multipart/form-data` and `application/octet-stream` are never unpacked.

Before 2.0.14 a body that was not whole gzip stopped the process, and so did the header without a body. Restify unpacks with a stream and has no handler for its errors, so one request without a sign-in was enough. The service server now reads gzip bodies itself and leaves all others to Restify. Code that calls `restify.plugins.bodyParser()` directly is not covered; use `serviceServer.bodyParser()` instead.

### Size Limit

`maxBodySize` counts the bytes as they were sent, and gzip packs up to about 1,030 times, so 32 KB could become 32 MiB in memory. `maxUnpackedBodySize` limits the result.

The default is 16 MiB. Parsed JSON can take about 28 times the size of its text (deeply nested arrays, measured on Node 22), and one such body still fits a process with a heap of 700 MB. The default is also available as `require('orator-serviceserver-restify').GzipBodyReader.MAX_UNPACKED_BODY_SIZE`.

A value that is not a number of bytes leaves the default in place. Plain bodies are not affected by this option; limit those with `maxBodySize`.

## CSV Bodies

The first line of the body names the columns. `pRequest.body` is an array with one object for each of the other lines, and `index` in it is the number of the line, from 0. Three request headers change how the text is read: `X-Content-Delimiter`, `X-Content-Quote` and `X-Content-Escape`.

Restify knows a fourth header, `X-Content-Columns`, for the names of the columns. It never worked, because Restify passes it on as a text and its CSV package only takes a list. From 2.0.14 a CSV body with that header gets a `400` with the code `InvalidContent`. Before that it stopped the process, and one request without a sign-in was enough. Here too, code that calls `restify.plugins.bodyParser()` directly is not covered.

A mistake in the CSV text itself, like a line with too few values, gets a `500` from Restify, as before.
