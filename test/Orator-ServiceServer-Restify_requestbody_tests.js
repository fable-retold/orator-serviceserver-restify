/**
* Request body tests for Orator ServiceServer Restify
*
* Every request gets exactly one answer whatever its body is, and the process stays up. Up to 2.0.13 two kinds of request
* ended it:
*
* - "Content-Encoding: gzip" on a body that was not gzip, on one that was cut off, or with no body at all. Restify's own
*   body reader unpacks with a stream whose errors nobody handled.
* - The header X-Content-Columns on a CSV body. Restify hands it to its CSV package, which throws, and nobody caught that.
*
* These tests build the service server, listen on a real port and talk to it over raw sockets, so they can count the
* answers on the wire. An uncaught throw in the server fails the running test, because Mocha reports an uncaught
* exception against it.
*
* The last suite needs a server in a process of its own, to see that the process really stays up and to measure its
* memory. That server is this same file, run by node instead of Mocha (see the end of the file).
*
* @license     MIT
*
* @author      Steven Velozo <steven@velozo.com>
*/

const Chai = require('chai');
const Expect = Chai.expect;

const libFable = require('fable');
const libChildProcess = require('child_process');
const libCrypto = require('crypto');
const libNet = require('net');
const libRestify = require('restify');
const libZlib = require('zlib');

const libOratorServiceServerRestify = require('../source/Orator-ServiceServer-Restify.js');

const _MiB = 1024 * 1024;
const _DefaultLimit = 16 * _MiB;

const _Text = JSON.stringify({ Name: 'Test', Value: 42, Text: 'x'.repeat(300) });
const _Packed = libZlib.gzipSync(_Text);

// Build a service server the way an Orator consumer does, listening on a free port. Every ...WithBodyParser route
// answers what it was given. Resolves { ServiceServer, Port, Seen, Close }: Seen has an entry for each request that
// reached a route.
function fBoot(pServiceOptions, pFableSettings)
{
	return new Promise((resolve, reject) =>
	{
		let tmpFable = new libFable(Object.assign({ Product: 'OratorRestify-RequestBodyTests', LogStreams: [] }, pFableSettings));
		tmpFable.serviceManager.addServiceType('OratorServiceServer', libOratorServiceServerRestify);
		let tmpServiceServer = tmpFable.serviceManager.instantiateServiceProvider('OratorServiceServer', pServiceOptions || {});
		let tmpSeen = [];
		let fEcho = (pRequest, pResponse, fNext) =>
		{
			let tmpBody = pRequest.body;
			let tmpSeenHere = (typeof tmpBody === 'string') ? { Text: tmpBody.length } : Buffer.isBuffer(tmpBody) ? { Bytes: tmpBody.length } : { Parsed: tmpBody };
			tmpSeen.push(tmpSeenHere);
			pResponse.send(tmpSeenHere);
			return fNext();
		};
		// What can happen to a request before the body parser gets it. Each of these goes on to /echo.
		let tmpBefore =
		{
			// The connection is cut the moment the whole request has arrived.
			'/cut-when-received': (pRequest, pResponse, fNext) =>
			{
				pRequest.once('end', () => pRequest.socket.destroy());
				return fNext();
			},
			// An earlier handler holds the request while it does something else, by itself or with restify's plugin for it.
			'/paused': (pRequest, pResponse, fNext) =>
			{
				pRequest.pause();
				setTimeout(fNext, 5);
			},
			'/paused-by-restify': (pRequest, pResponse, fNext) => libRestify.plugins.pre.pause()(pRequest, pResponse, () => setTimeout(fNext, 5))
		};
		tmpServiceServer.pre((pRequest, pResponse, fNext) =>
		{
			let fHandler = tmpBefore[pRequest.url];
			if (!fHandler)
			{
				return fNext();
			}
			pRequest.url = '/echo';
			return fHandler(pRequest, pResponse, fNext);
		});
		['get', 'put', 'post', 'del', 'patch', 'opts', 'head'].forEach((pVerb) => tmpServiceServer[pVerb + 'WithBodyParser']('/echo', fEcho));
		tmpServiceServer.post('/unpacks-to-1000', tmpServiceServer.bodyParser({ maxUnpackedBodySize: 1000 }), fEcho);
		tmpServiceServer.post('/unpacks-to-1000-as-text', tmpServiceServer.bodyParser({ maxUnpackedBodySize: '1000' }), fEcho);
		tmpServiceServer.post('/unpacks-to-anything', tmpServiceServer.bodyParser({ maxUnpackedBodySize: 0 }), fEcho);
		tmpServiceServer.post('/sends-no-more-than-packed', tmpServiceServer.bodyParser({ maxBodySize: _Packed.length }), fEcho);
		tmpServiceServer.post('/parsed-twice', tmpServiceServer.bodyParser(), tmpServiceServer.bodyParser(), fEcho);
		tmpServiceServer.post('/answered-first',
			(pRequest, pResponse, fNext) =>
			{
				pResponse.send('answered first');
				return fNext();
			},
			tmpServiceServer.bodyParser(), fEcho);
		tmpServiceServer.get('/memory', (pRequest, pResponse, fNext) =>
		{
			// A number of KiB, but node 18 on a Mac answers in bytes. In KiB it is always far below the bytes in use now.
			let tmpPeak = process.resourceUsage().maxRSS;
			let tmpIsBytes = (tmpPeak > (process.memoryUsage().rss / 4));
			pResponse.send({ PeakMiB: tmpPeak / (tmpIsBytes ? 1048576 : 1024) });
			return fNext();
		});
		let tmpSockets = new Set();
		tmpServiceServer.server.server.on('connection', (pSocket) =>
		{
			tmpSockets.add(pSocket);
			pSocket.once('close', () => tmpSockets.delete(pSocket));
		});
		tmpServiceServer.server.listen(0, '127.0.0.1', (pError) =>
		{
			if (pError)
			{
				return reject(pError);
			}
			return resolve(
				{
					ServiceServer: tmpServiceServer,
					Port: tmpServiceServer.server.address().port,
					Seen: tmpSeen,
					Close: () => new Promise((fClosed) =>
					{
						tmpSockets.forEach((pSocket) => pSocket.destroy());
						tmpServiceServer.server.close(() => fClosed());
					})
				});
		});
	});
}

// Split what came back on a connection into its answers, so an answer too many is seen as well as one too few.
function fAnswers(pText)
{
	let tmpAnswers = [];
	let tmpRest = pText;
	while (tmpRest.length > 0)
	{
		let tmpHeadEnd = tmpRest.indexOf('\r\n\r\n');
		let tmpStatus = /^HTTP\/1\.1 (\d{3}) /.exec(tmpRest);
		if (!tmpStatus || (tmpHeadEnd < 0))
		{
			throw new Error('not an HTTP answer: ' + JSON.stringify(tmpRest.slice(0, 120)));
		}
		let tmpHead = tmpRest.slice(0, tmpHeadEnd);
		let tmpLength = /\r\nContent-Length: (\d+)/i.exec(tmpHead);
		let tmpBodyEnd = tmpHeadEnd + 4 + (tmpLength ? Number(tmpLength[1]) : 0);
		tmpAnswers.push({ Status: Number(tmpStatus[1]), Head: tmpHead, Text: tmpRest.slice(tmpHeadEnd + 4, tmpBodyEnd) });
		tmpRest = tmpRest.slice(tmpBodyEnd);
	}
	return tmpAnswers;
}

// Write pPieces on one raw connection, a moment apart when there are several, and collect the answers until the server
// closes it. A server that never answers is given up on after three seconds. pOptions.HangUp cuts the connection from
// this side after the last piece.
function fSend(pPort, pPieces, pOptions)
{
	let tmpOptions = pOptions || {};
	return new Promise((resolve, reject) =>
	{
		let tmpChunks = [];
		let tmpPieces = pPieces.slice();
		let tmpGaveUp = null;
		let tmpSocket = libNet.connect({ host: '127.0.0.1', port: pPort }, () =>
		{
			tmpSocket.setNoDelay(true);
			let fWriteNext = () =>
			{
				if (tmpSocket.destroyed)
				{
					return;
				}
				if (tmpPieces.length > 0)
				{
					tmpSocket.write(tmpPieces.shift());
					setTimeout(fWriteNext, 2);
				}
				else if (tmpOptions.HangUp)
				{
					tmpSocket.destroy();
				}
			};
			fWriteNext();
		});
		tmpGaveUp = setTimeout(() => tmpSocket.destroy(), 3000);
		tmpSocket.on('data', (pChunk) => tmpChunks.push(pChunk));
		tmpSocket.on('error', () => { });
		tmpSocket.on('close', () =>
		{
			clearTimeout(tmpGaveUp);
			try
			{
				return resolve(fAnswers(Buffer.concat(tmpChunks).toString('latin1')));
			}
			catch (pError)
			{
				return reject(pError);
			}
		});
	});
}

// The bytes of one request. It is labelled gzip, JSON and "Connection: close" unless pHeaders says otherwise: a header
// set to null is left out.
function fRequest(pMethod, pPath, pBody, pHeaders)
{
	let tmpHeaders = Object.assign(
		{
			'Host': '127.0.0.1',
			'Connection': 'close',
			'Content-Type': 'application/json',
			'Content-Encoding': 'gzip',
			'Content-Length': pBody ? pBody.length : 0
		}, pHeaders);
	let tmpHead = pMethod + ' ' + pPath + ' HTTP/1.1\r\n';
	Object.keys(tmpHeaders).forEach((pName) => { tmpHead += (tmpHeaders[pName] === null) ? '' : (pName + ': ' + tmpHeaders[pName] + '\r\n'); });
	return Buffer.concat([Buffer.from(tmpHead + '\r\n'), pBody || Buffer.alloc(0)]);
}

// Send one request and return its answer, after checking that there was exactly one.
async function fAsk(pPort, pMethod, pPath, pBody, pHeaders)
{
	let tmpAnswers = await fSend(pPort, [fRequest(pMethod, pPath, pBody, pHeaders)]);
	Expect(tmpAnswers.length, 'answers to ' + pMethod + ' ' + pPath).to.equal(1);
	return tmpAnswers[0];
}

function fExpectBadGzip(pAnswer, pName)
{
	Expect(pAnswer.Status, pName).to.equal(400);
	let tmpError = JSON.parse(pAnswer.Text);
	Expect(tmpError.code, pName).to.equal('InvalidContent');
	Expect(tmpError.message, pName).to.match(/^Invalid gzip body: [a-z ]+$/);
}

function fSleep(pMs)
{
	return new Promise((resolve) => setTimeout(resolve, pMs));
}

// A gzip body that unpacks to pBytes of text. It is sent as about a thousandth of that.
function fPackedText(pBytes)
{
	return libZlib.gzipSync(Buffer.alloc(pBytes, 'a'));
}

// Every body the server must refuse with one 400: not gzip, cut off at each place that matters, and damaged.
function fBadBodies()
{
	let tmpBad =
	{
		'plain text': Buffer.from('this is not gzip'),
		'plain JSON': Buffer.from(_Text),
		'a zlib body': libZlib.deflateSync(_Text),
		'gzip with text behind it': Buffer.concat([_Packed, Buffer.from('more')])
	};
	// Inside the ten byte header, right behind it, in the data, and in the checksum and length at the end.
	[1, 2, 9, 10, 11, _Packed.length >> 1, _Packed.length - 9, _Packed.length - 8, _Packed.length - 4, _Packed.length - 1].forEach((pLength) =>
	{
		tmpBad['the first ' + pLength + ' of ' + _Packed.length + ' bytes'] = _Packed.subarray(0, pLength);
	});
	[_Packed.length - 1, _Packed.length - 8].forEach((pAt) =>
	{
		let tmpDamaged = Buffer.from(_Packed);
		tmpDamaged[pAt] ^= 0xff;
		tmpBad['byte ' + pAt + ' damaged'] = tmpDamaged;
	});
	return tmpBad;
}

if (typeof suite === 'function')
{
	suite('Orator-ServiceServer-Restify request bodies', function ()
	{
		[
			{ Name: 'default configuration', Options: {} },
			// Restify then throws when a handler calls its next() twice.
			{ Name: 'strictNext', Options: { RestifyConfiguration: { strictNext: true } } }
		].forEach((pServer) => suite('Bodies that are not whole gzip bodies (' + pServer.Name + ')', function ()
		{
			let tmpHarness = null;

			suiteSetup(async function ()
			{
				tmpHarness = await fBoot(pServer.Options);
			});

			suiteTeardown(async function ()
			{
				if (tmpHarness)
				{
					await tmpHarness.Close();
				}
			});

			test('a body that is not gzip gets one 400, and never reaches the route', async function ()
			{
				let tmpSeenBefore = tmpHarness.Seen.length;
				fExpectBadGzip(await fAsk(tmpHarness.Port, 'POST', '/echo', Buffer.from('this is not gzip')));
				Expect(tmpHarness.Seen.length).to.equal(tmpSeenBefore);
			});

			test('a body that was cut off or damaged gets one 400, wherever that happened', async function ()
			{
				let tmpBad = fBadBodies();
				let tmpSeenBefore = tmpHarness.Seen.length;
				await Promise.all(Object.keys(tmpBad).map(async (pName) => fExpectBadGzip(await fAsk(tmpHarness.Port, 'POST', '/echo', tmpBad[pName]), pName)));
				Expect(tmpHarness.Seen.length).to.equal(tmpSeenBefore);
			});

			test('a bad body gets its one 400 on every verb', async function ()
			{
				for (let tmpVerb of ['GET', 'PUT', 'POST', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'])
				{
					let tmpAnswer = await fAsk(tmpHarness.Port, tmpVerb, '/echo', Buffer.from('this is not gzip'));
					Expect(tmpAnswer.Status, tmpVerb).to.equal(400);
				}
			});

			test('a bad body that arrives in small pieces gets one 400', async function ()
			{
				let tmpCut = _Packed.subarray(0, 40);
				let tmpPieces = [fRequest('POST', '/echo', null, { 'Content-Length': tmpCut.length })];
				tmpCut.forEach((pByte) => tmpPieces.push(Buffer.from([pByte])));
				let tmpAnswers = await fSend(tmpHarness.Port, tmpPieces);
				Expect(tmpAnswers.length).to.equal(1);
				fExpectBadGzip(tmpAnswers[0]);
			});

			test('an empty body is answered as it is without the label', async function ()
			{
				let tmpEmpty =
				{
					'Content-Length: 0': {},
					'chunked, with nothing in it': { 'Content-Length': null, 'Transfer-Encoding': 'chunked' },
					'no length at all': { 'Content-Length': null }
				};
				for (let tmpVerb of ['POST', 'GET', 'DELETE'])
				{
					for (let tmpName of Object.keys(tmpEmpty))
					{
						for (let tmpType of ['application/json', 'text/plain', 'application/xml', null])
						{
							let tmpWhich = [tmpVerb, tmpName, tmpType].join(', ');
							let tmpHeaders = Object.assign({ 'Content-Type': tmpType }, tmpEmpty[tmpName]);
							let tmpBody = tmpHeaders['Transfer-Encoding'] ? Buffer.from('0\r\n\r\n') : null;
							let tmpLabelled = await fAsk(tmpHarness.Port, tmpVerb, '/echo', tmpBody, tmpHeaders);
							let tmpUnlabelled = await fAsk(tmpHarness.Port, tmpVerb, '/echo', tmpBody, Object.assign({}, tmpHeaders, { 'Content-Encoding': null }));
							Expect(tmpLabelled.Status, tmpWhich).to.equal(200);
							Expect(tmpLabelled.Text, tmpWhich).to.equal(tmpUnlabelled.Text);
						}
					}
				}
			});

			test('the connection carries the next request after a bad body', async function ()
			{
				let tmpAnswers = await fSend(tmpHarness.Port,
					[
						fRequest('POST', '/echo', Buffer.from('this is not gzip'), { Connection: 'keep-alive' }),
						fRequest('POST', '/echo', _Packed.subarray(0, 40), { Connection: 'keep-alive' }),
						fRequest('POST', '/echo', _Packed)
					]);
				Expect(tmpAnswers.map((pAnswer) => pAnswer.Status)).to.deep.equal([400, 400, 200]);
				Expect(JSON.parse(tmpAnswers[2].Text)).to.deep.equal({ Parsed: JSON.parse(_Text) });
			});

			test('a client that hangs up halfway through the body does not reach the route, and does not stop the process', async function ()
			{
				let tmpSeenBefore = tmpHarness.Seen.length;
				let tmpHalf = fRequest('POST', '/echo', _Packed).subarray(0, -40);
				await fSend(tmpHarness.Port, [tmpHalf], { HangUp: true });
				await fSend(tmpHarness.Port, [fRequest('POST', '/echo', null, { 'Content-Length': 100 })], { HangUp: true });
				await fSleep(100);
				Expect(tmpHarness.Seen.length).to.equal(tmpSeenBefore);
				Expect(tmpHarness.ServiceServer.server.inflightRequests(), 'requests restify still counts as being handled').to.equal(0);
				Expect((await fAsk(tmpHarness.Port, 'POST', '/echo', _Packed)).Status).to.equal(200);
			});

			test('a body that arrives after the answer was sent starts nothing more', async function ()
			{
				// Restify is done with a request once its answer is out. The plain body shows it: the two must not differ.
				for (let tmpBody of [Buffer.from(_Text), _Packed])
				{
					let tmpSeenBefore = tmpHarness.Seen.length;
					let tmpHeaders = Object.assign({ Connection: 'keep-alive' }, (tmpBody === _Packed) ? {} : { 'Content-Encoding': null });
					let tmpRequest = fRequest('POST', '/answered-first', tmpBody, tmpHeaders);
					let tmpAnswers = await fSend(tmpHarness.Port, [tmpRequest.subarray(0, -40), tmpRequest.subarray(-40), fRequest('POST', '/echo', _Packed)]);
					Expect(tmpAnswers.map((pAnswer) => JSON.parse(pAnswer.Text))).to.deep.equal(['answered first', { Parsed: JSON.parse(_Text) }]);
					Expect(tmpHarness.Seen.slice(tmpSeenBefore)).to.deep.equal([{ Parsed: JSON.parse(_Text) }]);
				}
			});

			test('a request that arrived whole reaches the route once with its whole body, even when the connection is cut right then', async function ()
			{
				// The plain body shows what an unlabelled one does: the two must not differ.
				for (let tmpBody of [Buffer.from(_Text), _Packed])
				{
					let tmpSeenBefore = tmpHarness.Seen.length;
					let tmpHeaders = (tmpBody === _Packed) ? {} : { 'Content-Encoding': null };
					await fSend(tmpHarness.Port, [fRequest('POST', '/cut-when-received', tmpBody, tmpHeaders)]);
					await fSleep(100);
					Expect(tmpHarness.Seen.slice(tmpSeenBefore)).to.deep.equal([{ Parsed: JSON.parse(_Text) }]);
				}
			});
		}));

		suite('Whole gzip bodies', function ()
		{
			let tmpHarness = null;

			suiteSetup(async function ()
			{
				tmpHarness = await fBoot();
			});

			suiteTeardown(async function ()
			{
				if (tmpHarness)
				{
					await tmpHarness.Close();
				}
			});

			test('a gzip body is parsed like the same body sent plain, whatever its content type', async function ()
			{
				let tmpBodies =
				[
					['application/json', _Text],
					['application/json; charset=utf-8', JSON.stringify({ Name: 'Zoë', Snowman: '\u2603', Face: '\ud83d\ude00' })],
					['application/json', ''],
					['application/json', '{ not JSON'],
					['application/vnd.api+json', _Text],
					['application/x-www-form-urlencoded', 'Name=Test&Value=42&List[]=1&List[]=2'],
					['text/plain', 'just text, Zoë'],
					['text/csv', 'Name,Value\nTest,42\n'],
					['application/xml', '<a>1</a>'],
					['Application/JSON', _Text],
					[';charset=utf-8', 'no type, only a charset']
				];
				for (let tmpBody of tmpBodies)
				{
					let tmpWhich = tmpBody.join(': ').slice(0, 60);
					let tmpPlain = await fAsk(tmpHarness.Port, 'POST', '/echo', Buffer.from(tmpBody[1]), { 'Content-Type': tmpBody[0], 'Content-Encoding': null });
					let tmpGzip = await fAsk(tmpHarness.Port, 'POST', '/echo', libZlib.gzipSync(tmpBody[1]), { 'Content-Type': tmpBody[0] });
					Expect(tmpGzip.Status, tmpWhich).to.equal(tmpPlain.Status);
					// Sent plain, the empty body never gets as far as the reader: Content-Length: 0 is enough for restify.
					Expect(tmpGzip.Text, tmpWhich).to.equal((tmpBody[1] === '') ? '{"Text":0}' : tmpPlain.Text);
				}
			});

			test('a gzip body is parsed on every verb whose body restify parses', async function ()
			{
				for (let tmpVerb of ['PUT', 'POST', 'DELETE', 'PATCH', 'OPTIONS'])
				{
					let tmpAnswer = await fAsk(tmpHarness.Port, tmpVerb, '/echo', _Packed);
					Expect(tmpAnswer.Status, tmpVerb).to.equal(200);
					Expect(JSON.parse(tmpAnswer.Text), tmpVerb).to.deep.equal({ Parsed: JSON.parse(_Text) });
				}
			});

			test('a gzip body is parsed when it arrives in pieces, or chunked', async function ()
			{
				let tmpInPieces = await fSend(tmpHarness.Port,
					[
						fRequest('POST', '/echo', null, { 'Content-Length': _Packed.length }),
						_Packed.subarray(0, 1), _Packed.subarray(1, 12), _Packed.subarray(12, 50), _Packed.subarray(50)
					]);
				let tmpChunked = await fSend(tmpHarness.Port,
					[
						fRequest('POST', '/echo', null, { 'Content-Length': null, 'Transfer-Encoding': 'chunked' }),
						Buffer.concat([Buffer.from('a\r\n'), _Packed.subarray(0, 10), Buffer.from('\r\n')]),
						Buffer.concat([Buffer.from((_Packed.length - 10).toString(16) + '\r\n'), _Packed.subarray(10), Buffer.from('\r\n0\r\n\r\n')])
					]);
				[tmpInPieces, tmpChunked].forEach((pAnswers) =>
				{
					Expect(pAnswers.length).to.equal(1);
					Expect(pAnswers[0].Status).to.equal(200);
					Expect(JSON.parse(pAnswers[0].Text)).to.deep.equal({ Parsed: JSON.parse(_Text) });
				});
			});

			test('a gzip body is parsed when an earlier handler had paused the request', async function ()
			{
				for (let tmpPath of ['/paused', '/paused-by-restify'])
				{
					let tmpAnswer = await fAsk(tmpHarness.Port, 'POST', tmpPath, _Packed);
					Expect(JSON.parse(tmpAnswer.Text), tmpPath).to.deep.equal({ Parsed: JSON.parse(_Text) });
				}
			});

			test('two gzip bodies joined, and zeros behind one, are gzip too', async function ()
			{
				let tmpJoined = Buffer.concat([libZlib.gzipSync('{"Name":'), libZlib.gzipSync('"Test"}')]);
				Expect(JSON.parse((await fAsk(tmpHarness.Port, 'POST', '/echo', tmpJoined)).Text)).to.deep.equal({ Parsed: { Name: 'Test' } });
				let tmpPadded = Buffer.concat([_Packed, Buffer.alloc(20)]);
				Expect(JSON.parse((await fAsk(tmpHarness.Port, 'POST', '/echo', tmpPadded)).Text)).to.deep.equal({ Parsed: JSON.parse(_Text) });
			});

			test('Content-MD5 is checked against the bytes as they were sent', async function ()
			{
				let fDigest = (pBytes) => libCrypto.createHash('md5').update(pBytes).digest('base64');
				let tmpRight = await fAsk(tmpHarness.Port, 'POST', '/echo', _Packed, { 'Content-MD5': fDigest(_Packed) });
				Expect(tmpRight.Status).to.equal(200);
				let tmpWrong = await fAsk(tmpHarness.Port, 'POST', '/echo', _Packed, { 'Content-MD5': fDigest(_Text) });
				Expect(tmpWrong.Status).to.equal(400);
				Expect(JSON.parse(tmpWrong.Text).code).to.equal('BadDigest');
				fExpectBadGzip(await fAsk(tmpHarness.Port, 'POST', '/echo', Buffer.from('this is not gzip'), { 'Content-MD5': fDigest(_Packed) }));
				// Restify does not check it for a body with nothing in it.
				let tmpNothing = await fAsk(tmpHarness.Port, 'POST', '/echo', libZlib.gzipSync(''), { 'Content-MD5': fDigest(_Text) });
				Expect(tmpNothing.Text).to.equal('{"Text":0}');
			});

			test('two body parsers on one route parse the body once', async function ()
			{
				Expect(JSON.parse((await fAsk(tmpHarness.Port, 'POST', '/parsed-twice', _Packed)).Text)).to.deep.equal({ Parsed: JSON.parse(_Text) });
				fExpectBadGzip(await fAsk(tmpHarness.Port, 'POST', '/parsed-twice', Buffer.from('this is not gzip')));
			});

			test('the body parser is still the two handlers restify makes, under the same names', function ()
			{
				let fShape = (pHandlers) => pHandlers.map((fHandler) => fHandler.name + ', ' + fHandler.length);
				Expect(fShape(tmpHarness.ServiceServer.bodyParser())).to.deep.equal(fShape(libRestify.plugins.bodyParser()));
			});

			test('restify still answers the bodies that are not unpacked: other encodings and multipart', async function ()
			{
				let tmpDeflate = await fAsk(tmpHarness.Port, 'POST', '/echo', libZlib.deflateSync(_Text), { 'Content-Encoding': 'deflate' });
				Expect(tmpDeflate.Status).to.equal(415);
				Expect(tmpDeflate.Head).to.match(/\r\nAccept-Encoding: gzip/);
				let tmpMultipart = await fAsk(tmpHarness.Port, 'POST', '/echo', _Packed, { 'Content-Type': 'multipart/form-data; boundary=abc' });
				Expect(tmpMultipart.Status).to.equal(400);
				Expect(JSON.parse(tmpMultipart.Text).message).to.match(/^MultipartParser/);
				// Without a content type restify does not read the body at all.
				Expect((await fAsk(tmpHarness.Port, 'POST', '/echo', Buffer.from('this is not gzip'), { 'Content-Type': null })).Text).to.equal('{}');
			});
		});

		suite('The limit on what a gzip body unpacks to', function ()
		{
			let tmpHarness = null;

			suiteSetup(async function ()
			{
				tmpHarness = await fBoot();
			});

			suiteTeardown(async function ()
			{
				if (tmpHarness)
				{
					await tmpHarness.Close();
				}
			});

			// Send a text that unpacks to pBytes; the status, and the number of characters the route saw.
			let fUnpack = async (pPort, pPath, pBytes) =>
			{
				let tmpAnswer = await fAsk(pPort, 'POST', pPath, fPackedText(pBytes), { 'Content-Type': 'text/plain' });
				let tmpAnswered = JSON.parse(tmpAnswer.Text);
				return [tmpAnswer.Status, (tmpAnswer.Status === 200) ? tmpAnswered.Text : (tmpAnswered.code + ': ' + tmpAnswered.message)];
			};

			test('without a setting it is 16 MiB', async function ()
			{
				Expect(libOratorServiceServerRestify.GzipBodyReader.MAX_UNPACKED_BODY_SIZE).to.equal(_DefaultLimit);
				Expect(await fUnpack(tmpHarness.Port, '/echo', _DefaultLimit)).to.deep.equal([200, _DefaultLimit]);
				Expect(await fUnpack(tmpHarness.Port, '/echo', _DefaultLimit + 1)).to.deep.equal([413, 'PayloadTooLarge: Request body unpacks to more than 16777216 bytes']);
			});

			test('maxUnpackedBodySize sets it for one parser, as a number or as text', async function ()
			{
				for (let tmpPath of ['/unpacks-to-1000', '/unpacks-to-1000-as-text'])
				{
					Expect(await fUnpack(tmpHarness.Port, tmpPath, 1000), tmpPath).to.deep.equal([200, 1000]);
					Expect(await fUnpack(tmpHarness.Port, tmpPath, 1001), tmpPath).to.deep.equal([413, 'PayloadTooLarge: Request body unpacks to more than 1000 bytes']);
				}
			});

			test('maxUnpackedBodySize 0 takes it away', async function ()
			{
				Expect(await fUnpack(tmpHarness.Port, '/unpacks-to-anything', _DefaultLimit + _MiB)).to.deep.equal([200, _DefaultLimit + _MiB]);
			});

			test('a body that was sent plain has no limit, although restify 12 stops at 2 MiB unless it is told otherwise', async function ()
			{
				let tmpAnswer = await fAsk(tmpHarness.Port, 'POST', '/echo', Buffer.alloc(5 * _MiB, 'a'), { 'Content-Type': 'text/plain', 'Content-Encoding': null });
				Expect([tmpAnswer.Status, JSON.parse(tmpAnswer.Text)]).to.deep.equal([200, { Text: 5 * _MiB }]);
			});

			test('it does not touch a body that was sent plain', async function ()
			{
				let tmpAnswer = await fAsk(tmpHarness.Port, 'POST', '/unpacks-to-1000', Buffer.alloc(5000, 'a'), { 'Content-Type': 'text/plain', 'Content-Encoding': null });
				Expect(tmpAnswer.Text).to.equal('{"Text":5000}');
			});

			test('maxBodySize counts the bytes as they were sent, and refuses a gzip body over it with one 413', async function ()
			{
				Expect(_Text.length).to.be.above(_Packed.length);
				Expect((await fAsk(tmpHarness.Port, 'POST', '/sends-no-more-than-packed', _Packed)).Status).to.equal(200);
				// One byte more, which would unpack just the same.
				let tmpAnswer = await fAsk(tmpHarness.Port, 'POST', '/sends-no-more-than-packed', Buffer.concat([_Packed, Buffer.alloc(1)]));
				Expect(tmpAnswer.Status).to.equal(413);
				Expect(JSON.parse(tmpAnswer.Text)).to.deep.equal({ code: 'PayloadTooLarge', message: 'Request body size exceeds ' + _Packed.length });
			});

			test('BodyParserConfiguration sets it for every route of a server', async function ()
			{
				let tmpCases =
				[
					{ Name: 'from the service options', Options: { BodyParserConfiguration: { maxUnpackedBodySize: 500 } }, Settings: {}, Limit: 500 },
					{ Name: 'from the fable settings', Options: {}, Settings: { BodyParserConfiguration: { maxUnpackedBodySize: 600 } }, Limit: 600 },
					{ Name: 'the service options win', Options: { BodyParserConfiguration: { maxUnpackedBodySize: 500 } }, Settings: { BodyParserConfiguration: { maxUnpackedBodySize: 600 } }, Limit: 500 }
				];
				for (let tmpCase of tmpCases)
				{
					let tmpConfigured = await fBoot(tmpCase.Options, tmpCase.Settings);
					try
					{
						Expect(await fUnpack(tmpConfigured.Port, '/echo', tmpCase.Limit), tmpCase.Name).to.deep.equal([200, tmpCase.Limit]);
						Expect((await fUnpack(tmpConfigured.Port, '/echo', tmpCase.Limit + 1))[0], tmpCase.Name).to.equal(413);
						// What a route's own parser is given still comes first.
						Expect(await fUnpack(tmpConfigured.Port, '/unpacks-to-1000', 1000), tmpCase.Name).to.deep.equal([200, 1000]);
					}
					finally
					{
						await tmpConfigured.Close();
					}
				}
			});

			test('a value that is not a size leaves the default in place, and never no limit', function ()
			{
				let fLimit = libOratorServiceServerRestify.GzipBodyReader.unpackedLimit;
				[undefined, null, '', '  ', 'lots', NaN, -1, true, {}, []].forEach((pValue) => Expect(fLimit(pValue), String(pValue)).to.equal(_DefaultLimit));
				Expect(fLimit(2000.9)).to.equal(2000);
				Expect(fLimit(0.5)).to.equal(1);
				// The longest text node can hold, which is also what "no limit" comes down to.
				let tmpLongest = require('buffer').constants.MAX_STRING_LENGTH;
				[0, '0', Infinity, Number.MAX_SAFE_INTEGER].forEach((pValue) => Expect(fLimit(pValue), String(pValue)).to.equal(tmpLongest));
			});
		});

		suite('CSV bodies', function ()
		{
			const _CSV = Buffer.from('Name,Value\nTest,42\n');
			let tmpHarness = null;
			// Send a plain body of pType, and give back [status, what the route got or the error].
			let fSendCSV = async (pBody, pType, pHeaders) =>
			{
				let tmpAnswer = await fAsk(tmpHarness.Port, 'POST', '/echo', pBody, Object.assign({ 'Content-Type': pType, 'Content-Encoding': null }, pHeaders));
				return [tmpAnswer.Status, JSON.parse(tmpAnswer.Text)];
			};

			suiteSetup(async function ()
			{
				tmpHarness = await fBoot();
			});

			suiteTeardown(async function ()
			{
				if (tmpHarness)
				{
					await tmpHarness.Close();
				}
			});

			test('X-Content-Columns gets one 400, whatever its value, and never reaches the route', async function ()
			{
				let tmpSeenBefore = tmpHarness.Seen.length;
				for (let tmpType of ['text/csv', 'text/tsv', 'text/tab-separated-values', 'text/csv; charset=utf-8'])
				{
					for (let tmpValue of ['x', 'Name,Value', 'true', 'false', '["Name"]', '%s %d 100%'])
					{
						let tmpWhich = tmpType + ', ' + tmpValue;
						let [tmpStatus, tmpError] = await fSendCSV(_CSV, tmpType, { 'X-Content-Columns': tmpValue });
						Expect(tmpStatus, tmpWhich).to.equal(400);
						Expect(tmpError.code, tmpWhich).to.equal('InvalidContent');
						Expect(tmpError.message, tmpWhich).to.match(/^Cannot parse the request body: Invalid option columns/);
					}
				}
				Expect(tmpHarness.Seen.length).to.equal(tmpSeenBefore);
			});

			test('it gets the same 400 on a gzip body', async function ()
			{
				let tmpAnswer = await fAsk(tmpHarness.Port, 'POST', '/echo', libZlib.gzipSync(_CSV), { 'Content-Type': 'text/csv', 'X-Content-Columns': 'x' });
				Expect(tmpAnswer.Status).to.equal(400);
				Expect(JSON.parse(tmpAnswer.Text).message).to.match(/^Cannot parse the request body: Invalid option columns/);
			});

			test('it changes nothing for a body that is not CSV, or not there', async function ()
			{
				let tmpColumns = { 'X-Content-Columns': 'x' };
				Expect(await fSendCSV(Buffer.from('{"n":1}'), 'application/json', tmpColumns)).to.deep.equal([200, { Parsed: { n: 1 } }]);
				Expect(await fSendCSV(_CSV, 'text/plain', tmpColumns)).to.deep.equal([200, { Text: _CSV.length }]);
				Expect(await fSendCSV(null, 'text/csv', tmpColumns)).to.deep.equal(await fSendCSV(null, 'text/csv', {}));
			});

			test('a CSV body is parsed as before, and so are the other headers for it', async function ()
			{
				let tmpRows = [200, { Parsed: [{ Name: 'Test', Value: '42', index: 0 }] }];
				Expect(await fSendCSV(_CSV, 'text/csv')).to.deep.equal(tmpRows);
				Expect(await fSendCSV(Buffer.from('Name\tValue\nTest\t42\n'), 'text/tsv')).to.deep.equal(tmpRows);
				Expect(await fSendCSV(Buffer.from('Name;Value\nTest;42\n'), 'text/csv', { 'X-Content-Delimiter': ';' })).to.deep.equal(tmpRows);
				Expect(await fSendCSV(Buffer.from("'Name',Value\n'Test',42\n"), 'text/csv', { 'X-Content-Quote': "'" })).to.deep.equal(tmpRows);
				Expect(await fSendCSV(Buffer.from('Name,Value\n"a!"b",42\n'), 'text/csv', { 'X-Content-Escape': '!' }))
					.to.deep.equal([200, { Parsed: [{ Name: 'a"b', Value: '42', index: 0 }] }]);
			});

			test('a mistake in a CSV body still gets the answer restify gives it', async function ()
			{
				let [tmpStatus, tmpError] = await fSendCSV(Buffer.from('Name,Value\nTest\n'), 'text/csv');
				Expect(tmpStatus).to.equal(500);
				Expect(tmpError.message).to.contain('Invalid Record Length');
			});

			test('what the route throws is not taken for a bad body', function ()
			{
				let tmpThrown = new Error('thrown by the route');
				let tmpCalls = [];
				let fParseBody = libOratorServiceServerRestify.BodyParseGuard.guard((pRequest, pResponse, fNext) => fNext());
				Expect(() => fParseBody({}, {}, (pError) =>
				{
					tmpCalls.push(pError);
					throw tmpThrown;
				})).to.throw(tmpThrown);
				Expect(tmpCalls).to.deep.equal([undefined]);
			});

			test('a parser that throws and then goes on anyway still gets one answer', function ()
			{
				let tmpCalls = [];
				let fGoOn = () => { };
				let fParseBody = libOratorServiceServerRestify.BodyParseGuard.guard((pRequest, pResponse, fNext) =>
				{
					fGoOn = fNext;
					throw new Error('%s is wrong');
				});
				fParseBody({}, {}, (pError) => tmpCalls.push(pError));
				fGoOn();
				Expect(tmpCalls.length).to.equal(1);
				Expect(tmpCalls[0].statusCode).to.equal(400);
				Expect(tmpCalls[0].message).to.equal('Cannot parse the request body: %s is wrong');
			});
		});

		suite('A server in a process of its own', function ()
		{
			let tmpServer = null;
			let tmpPort = 0;

			suiteSetup(async function ()
			{
				tmpServer = libChildProcess.fork(__filename, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
				tmpPort = await new Promise((resolve, reject) =>
				{
					tmpServer.once('message', (pMessage) => resolve(/** @type {any} */ (pMessage).Port));
					tmpServer.once('exit', (pCode) => reject(new Error('the server process ended with ' + pCode + ' before it listened')));
				});
			});

			suiteTeardown(function ()
			{
				if (tmpServer)
				{
					tmpServer.kill();
				}
			});

			test('answers a crowd of bad bodies, one 400 each, and stays up', async function ()
			{
				let tmpBad = fBadBodies();
				let tmpNames = Object.keys(tmpBad);
				for (let tmpRound = 0; tmpRound < 5; tmpRound++)
				{
					await Promise.all(tmpNames.map(async (pName) => fExpectBadGzip(await fAsk(tmpPort, 'POST', '/echo', tmpBad[pName]), pName)));
					Expect((await fAsk(tmpPort, 'POST', '/echo', _Packed)).Status).to.equal(200);
				}
				let tmpColumns = await fAsk(tmpPort, 'POST', '/echo', Buffer.from('a,b\n1,2\n'), { 'Content-Type': 'text/csv', 'Content-Encoding': null, 'X-Content-Columns': 'x' });
				Expect(tmpColumns.Status).to.equal(400);
				await fSleep(100);
				Expect(tmpServer.exitCode, 'the exit code of the server process').to.equal(null);
				Expect(tmpServer.signalCode, 'the signal that ended the server process').to.equal(null);
			});

			test('does not unpack a small body that would become a big one', async function ()
			{
				// 32 KB that unpack to 32 MiB. Without the limit that took the server some 130 MiB; unpacking stops at 16 MiB
				// now. Kept this small on purpose, so the test is harmless on a server that has no limit.
				let fPeak = async () => JSON.parse((await fAsk(tmpPort, 'GET', '/memory', null, { 'Content-Encoding': null })).Text).PeakMiB;
				let tmpPacked = fPackedText(2 * _DefaultLimit);
				Expect(tmpPacked.length).to.be.below(40000);
				let tmpBefore = await fPeak();
				let tmpAnswer = await fAsk(tmpPort, 'POST', '/echo', tmpPacked, { 'Content-Type': 'text/plain' });
				let tmpGrown = (await fPeak()) - tmpBefore;
				Expect(tmpAnswer.Status).to.equal(413);
				Expect(tmpGrown, 'MiB the peak memory of the server grew by').to.be.below(64);
			});
		});
	});
}
else
{
	// Run by node, not by Mocha: be the server of the last suite. It ends with the process that started it.
	fBoot().then((pHarness) => process.send({ Port: pHarness.Port }));
	process.on('disconnect', () => process.exit(0));
}
