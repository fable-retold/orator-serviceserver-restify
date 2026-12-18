/**
* Upgrade refusal tests for Orator ServiceServer Restify
*
* A request that asks for a protocol upgrade gets a 400 and a closed socket, and the process stays up.
*
* Before 2.0.13 a server built with restify's default handleUpgrades off forwarded the upgrade to restify's 'upgrade'
* event and nothing answered it: the socket hung, and a client that reset it stopped the process with an uncaught
* ECONNRESET. These tests build the service server, listen on a real port and talk to it over raw sockets. An uncaught
* throw in the server fails the running test, because Mocha reports an uncaught exception against it.
*
* The server's end of each socket is watched through the http server's 'connection' event rather than through
* 'upgrade', because a second 'upgrade' listener, on the restify server or on the http server under it, makes the
* refusal stand aside.
*
* @license     MIT
*
* @author      Steven Velozo <steven@velozo.com>
*/

const Chai = require('chai');
const Expect = Chai.expect;

const libFable = require('fable');
const libHttp = require('http');
const libNet = require('net');
const libEvents = require('events');

const libOratorServiceServerRestify = require('../source/Orator-ServiceServer-Restify.js');
const libUpgradeRefusal = libOratorServiceServerRestify.UpgradeRefusal;

const _RootText = 'upgrade test root';

// A response big enough that it is still being written when a second request arrives behind it. 32 MiB is far more
// than the loopback socket buffers hold on macOS or Linux.
const _BigBytes = 32 * 1024 * 1024;

const _UpgradeHeaders = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';

// Build a service server the way an Orator consumer does, with a few routes, listening on a free port. Resolves
// { Fable, ServiceServer, Restify, Port, Logged, ServerSockets, Close }.
function fBoot(pServiceOptions)
{
	return new Promise((resolve, reject) =>
	{
		let tmpFable = new libFable({ Product: 'OratorRestify-UpgradeTests', LogStreams: [] });
		let tmpLogged = [];
		let tmpInfo = tmpFable.log.info.bind(tmpFable.log);
		tmpFable.log.info = (pMessage, pData) => { tmpLogged.push(String(pMessage)); return tmpInfo(pMessage, pData); };
		tmpFable.serviceManager.addServiceType('OratorServiceServer', libOratorServiceServerRestify);
		let tmpServiceServer = tmpFable.serviceManager.instantiateServiceProvider('OratorServiceServer', pServiceOptions || {});
		let tmpRestify = tmpServiceServer.server;
		// writeHead with a headers object: the call that threw on restify's upgrade response.
		tmpRestify.get('/', (pRequest, pResponse, fNext) =>
		{
			pResponse.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(_RootText) });
			pResponse.end(_RootText);
			return fNext();
		});
		// Answers late, so a request pipelined behind it arrives while it is still pending.
		tmpRestify.get('/slow', (pRequest, pResponse, fNext) =>
		{
			setTimeout(() =>
			{
				pResponse.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 4 });
				pResponse.end('slow');
				return fNext();
			}, 200);
		});
		tmpRestify.get('/big', (pRequest, pResponse, fNext) =>
		{
			pResponse.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': _BigBytes });
			pResponse.end(Buffer.alloc(_BigBytes, 'A'));
			return fNext();
		});
		// Every socket the server accepts, by the client's port, so a test can see when the server's end closes and
		// teardown can destroy them: if the refusal regresses, a socket stays open and close() would wait on it.
		let tmpServerSockets = {};
		tmpRestify.server.on('connection', (pSocket) =>
		{
			let tmpEntry = { Socket: pSocket, ClosedAt: null };
			tmpServerSockets[pSocket.remotePort] = tmpEntry;
			pSocket.once('close', () => { tmpEntry.ClosedAt = process.hrtime.bigint(); });
		});
		tmpRestify.listen(0, '127.0.0.1', (pError) =>
		{
			if (pError)
			{
				return reject(pError);
			}
			return resolve(
				{
					Fable: tmpFable,
					ServiceServer: tmpServiceServer,
					Restify: tmpRestify,
					Port: tmpRestify.address().port,
					Logged: tmpLogged,
					ServerSockets: tmpServerSockets,
					Close: () => new Promise((fClosed) =>
					{
						Object.keys(tmpServerSockets).forEach((pKey) => tmpServerSockets[pKey].Socket.destroy());
						tmpRestify.close(() => fClosed());
					})
				});
		});
	});
}

// Resolves with the time the server's end of the connection from client port pClientPort closed.
function fServerClosed(pHarness, pClientPort)
{
	return new Promise((resolve, reject) =>
	{
		let tmpWaited = 0;
		let fLook = () =>
		{
			let tmpEntry = pHarness.ServerSockets[pClientPort];
			if (tmpEntry && tmpEntry.ClosedAt)
			{
				return resolve(tmpEntry.ClosedAt);
			}
			if (tmpEntry)
			{
				return tmpEntry.Socket.once('close', () => resolve(tmpEntry.ClosedAt || process.hrtime.bigint()));
			}
			tmpWaited += 10;
			if (tmpWaited > 2000)
			{
				return reject(new Error('the server never saw a connection from port ' + pClientPort));
			}
			setTimeout(fLook, 10);
		};
		fLook();
	});
}

// A plain GET, answered by the normal router. Resolves { Status, Body }.
function fGet(pPort, pPath)
{
	return new Promise((resolve, reject) =>
	{
		let tmpRequest = libHttp.get({ host: '127.0.0.1', port: pPort, path: pPath, agent: false }, (pResponse) =>
		{
			let tmpChunks = [];
			pResponse.on('data', (pChunk) => tmpChunks.push(pChunk));
			pResponse.on('end', () => resolve({ Status: pResponse.statusCode, Body: Buffer.concat(tmpChunks).toString('utf8') }));
		});
		tmpRequest.on('error', reject);
	});
}

// Write pText on a raw socket and collect everything the server sends until the connection closes. Resolves
// { Text, Ended, Error, LocalPort }. pOptions.ResetAfterMs resets the socket from the client side that long after
// writing, and pOptions.ResetOnData resets it as the answer arrives, while the server is still holding it open.
function fRaw(pPort, pText, pOptions)
{
	let tmpOptions = pOptions || {};
	return new Promise((resolve) =>
	{
		let tmpChunks = [];
		let tmpEnded = false;
		let tmpError = null;
		let tmpLocalPort = 0;
		let tmpSocket = libNet.connect({ host: '127.0.0.1', port: pPort, allowHalfOpen: !!tmpOptions.ResetOnData }, () =>
		{
			tmpLocalPort = tmpSocket.localPort;
			tmpSocket.write(pText);
			if (tmpOptions.ResetAfterMs !== undefined)
			{
				setTimeout(() => /** @type {any} */ (tmpSocket).resetAndDestroy(), tmpOptions.ResetAfterMs);
			}
		});
		tmpSocket.on('data', (pChunk) =>
		{
			tmpChunks.push(pChunk);
			if (tmpOptions.ResetOnData && !tmpSocket.destroyed)
			{
				/** @type {any} */ (tmpSocket).resetAndDestroy();
			}
		});
		tmpSocket.on('end', () => { tmpEnded = true; });
		tmpSocket.on('error', (pError) => { tmpError = pError; });
		tmpSocket.on('close', () => resolve({ Text: Buffer.concat(tmpChunks).toString('latin1'), Ended: tmpEnded, Error: tmpError, LocalPort: tmpLocalPort }));
	});
}

function fUpgradeRequest(pPath, pExtra)
{
	return 'GET ' + pPath + ' HTTP/1.1\r\nHost: 127.0.0.1\r\n' + _UpgradeHeaders + '\r\n' + (pExtra || '');
}

function fMsSince(pStart, pEnd)
{
	return Number((pEnd || process.hrtime.bigint()) - pStart) / 1e6;
}

function fSleep(pMs)
{
	return new Promise((resolve) => setTimeout(resolve, pMs));
}

suite('Orator-ServiceServer-Restify upgrade refusal', function ()
{
	suite('Default configuration (handleUpgrades off)', function ()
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

		test('the refusal is mounted and is the only upgrade listener', function ()
		{
			Expect(tmpHarness.ServiceServer.UpgradesRefused).to.equal(true);
			Expect(tmpHarness.Restify.listenerCount('upgrade')).to.equal(1);
		});

		test('a plain GET is served', async function ()
		{
			let tmpAnswer = await fGet(tmpHarness.Port, '/');
			Expect(tmpAnswer.Status).to.equal(200);
			Expect(tmpAnswer.Body).to.equal(_RootText);
		});

		test('GET / asking for a WebSocket gets a 400, the server closes the socket, and keeps serving', async function ()
		{
			let tmpRefused = await fRaw(tmpHarness.Port, fUpgradeRequest('/'));
			Expect(tmpRefused.Text).to.equal(libUpgradeRefusal.REFUSAL);
			Expect(tmpRefused.Text.split('\r\n')[0]).to.equal('HTTP/1.1 400 Bad Request');
			Expect(tmpRefused.Ended, 'the server ended its side').to.equal(true);
			let tmpAfter = await fGet(tmpHarness.Port, '/');
			Expect(tmpAfter.Status).to.equal(200);
			Expect(tmpHarness.Logged.some((pLine) => pLine.indexOf('refused an upgrade request: GET / (Upgrade: websocket)') >= 0)).to.equal(true);
		});

		test('every path is refused the same way, a routed one and an unknown one, and h2c too', async function ()
		{
			let tmpRouted = await fRaw(tmpHarness.Port, fUpgradeRequest('/slow'));
			Expect(tmpRouted.Text).to.equal(libUpgradeRefusal.REFUSAL);
			let tmpUnknown = await fRaw(tmpHarness.Port, fUpgradeRequest('/1.0/no-such-route'));
			Expect(tmpUnknown.Text).to.equal(libUpgradeRefusal.REFUSAL);
			let tmpH2C = await fRaw(tmpHarness.Port, 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAAP__\r\n\r\n');
			Expect(tmpH2C.Text).to.equal(libUpgradeRefusal.REFUSAL);
		});

		test('bytes sent after the upgrade headers are read and discarded, so the socket closes as soon as the client does', async function ()
		{
			// Node hands the socket over paused. Unless the refusal reads it, the client's FIN waits behind the unread
			// bytes and the socket stays open until the linger limit.
			let tmpStart = process.hrtime.bigint();
			let tmpRefused = await fRaw(tmpHarness.Port, fUpgradeRequest('/', 'x'.repeat(64 * 1024)));
			let tmpClosedAt = await fServerClosed(tmpHarness, tmpRefused.LocalPort);
			Expect(tmpRefused.Text).to.equal(libUpgradeRefusal.REFUSAL);
			Expect(tmpRefused.Error, 'no reset reached the client').to.equal(null);
			Expect(fMsSince(tmpStart, tmpClosedAt)).to.be.below(1000);
		});

		test('a client that resets the socket mid-upgrade does not stop the process', async function ()
		{
			await fRaw(tmpHarness.Port, fUpgradeRequest('/'), { ResetAfterMs: 0 });
			await fRaw(tmpHarness.Port, fUpgradeRequest('/'), { ResetOnData: true });
			await fRaw(tmpHarness.Port, fUpgradeRequest('/'), { ResetOnData: true });
			await fSleep(200);
			let tmpAfter = await fGet(tmpHarness.Port, '/');
			Expect(tmpAfter.Status).to.equal(200);
		});

		test('a client that never closes its side is closed by the server at the linger limit, even one that keeps sending', async function ()
		{
			this.timeout(libUpgradeRefusal.LINGER_MS + 4000);
			// The client cannot see the server close: the server already sent its FIN, so closing the socket after that
			// sends nothing more. Watch the server's end instead. The trickling client proves the limit is a hard one and
			// not an idle timeout, which a byte every few hundred milliseconds would hold open forever.
			let fHold = (pTrickleMs) =>
			{
				return new Promise((resolve, reject) =>
				{
					let tmpText = '';
					let tmpEnded = false;
					let tmpTrickle = null;
					let tmpClient = libNet.connect({ host: '127.0.0.1', port: tmpHarness.Port, allowHalfOpen: true }, () =>
					{
						tmpClient.write(fUpgradeRequest('/'));
						if (pTrickleMs)
						{
							tmpTrickle = setInterval(() => { if (!tmpClient.destroyed) { tmpClient.write('.'); } }, pTrickleMs);
						}
						fServerClosed(tmpHarness, tmpClient.localPort).then((pClosedAt) =>
						{
							clearInterval(tmpTrickle);
							tmpClient.destroy();
							return resolve({ ClosedAt: pClosedAt, Text: tmpText, Ended: tmpEnded });
						}, reject);
					});
					tmpClient.on('data', (pChunk) => { tmpText += pChunk; });
					tmpClient.on('end', () => { tmpEnded = true; });
					tmpClient.on('error', () => { });
				});
			};
			let tmpStart = process.hrtime.bigint();
			let tmpHeld = await Promise.all([fHold(0), fHold(300)]);
			tmpHeld.forEach((pHeld, pIndex) =>
			{
				let tmpName = (pIndex === 0) ? 'the silent client' : 'the trickling client';
				Expect(pHeld.Text, tmpName).to.equal(libUpgradeRefusal.REFUSAL);
				Expect(pHeld.Ended, tmpName + ': the answer ended with the server\'s FIN').to.equal(true);
				Expect(fMsSince(tmpStart, pHeld.ClosedAt), tmpName).to.be.at.least(libUpgradeRefusal.LINGER_MS - 250);
				Expect(fMsSince(tmpStart, pHeld.ClosedAt), tmpName).to.be.below(libUpgradeRefusal.LINGER_MS + 2000);
			});
		});

		test('a client that closes its side does not wait for the linger limit', async function ()
		{
			let tmpStart = process.hrtime.bigint();
			let tmpRefused = await fRaw(tmpHarness.Port, fUpgradeRequest('/'));
			let tmpClosedAt = await fServerClosed(tmpHarness, tmpRefused.LocalPort);
			Expect(tmpRefused.Text).to.equal(libUpgradeRefusal.REFUSAL);
			Expect(fMsSince(tmpStart, tmpClosedAt)).to.be.below(1000);
		});

		test('an upgrade pipelined behind a GET closes the connection rather than answer the GET with the 400', async function ()
		{
			// /slow answers after a timer, so its response is still pending when Node parses the upgrade.
			let tmpPipelined = await fRaw(tmpHarness.Port, 'GET /slow HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n' + fUpgradeRequest('/'));
			Expect(tmpPipelined.Text.indexOf('400 Bad Request'), 'the 400 reached a client that is waiting on its GET').to.equal(-1);
			await fSleep(300);
			let tmpAfter = await fGet(tmpHarness.Port, '/');
			Expect(tmpAfter.Status).to.equal(200);
		});

		test('an upgrade sent while a large response is still streaming does not land inside its body', async function ()
		{
			this.timeout(10000);
			let tmpResult = await new Promise((resolve) =>
			{
				let tmpChunks = [];
				let tmpClient = libNet.connect({ host: '127.0.0.1', port: tmpHarness.Port }, () =>
				{
					// Read nothing yet, so the body backs up on the server and is still being written when the upgrade comes.
					tmpClient.pause();
					tmpClient.write('GET /big HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
					setTimeout(() =>
					{
						tmpClient.write(fUpgradeRequest('/'));
						setTimeout(() => tmpClient.resume(), 100);
					}, 100);
				});
				tmpClient.on('data', (pChunk) => tmpChunks.push(pChunk));
				tmpClient.on('error', () => { });
				tmpClient.on('close', () => resolve(Buffer.concat(tmpChunks).toString('latin1')));
			});
			Expect(tmpResult.indexOf('HTTP/1.1 200'), 'the big response started').to.equal(0);
			// The body is cut off where the connection closed, with nothing after it and no 400 inside it.
			let tmpBody = tmpResult.slice(tmpResult.indexOf('\r\n\r\n') + 4);
			Expect(tmpBody.length, 'the body was still being written when the upgrade arrived').to.be.below(_BigBytes);
			Expect(/^A*$/.test(tmpBody), 'the 400 was spliced into the body').to.equal(true);
			let tmpAfter = await fGet(tmpHarness.Port, '/');
			Expect(tmpAfter.Status).to.equal(200);
		});
	});

	suite('A consumer that listens on upgrade itself', function ()
	{
		let tmpHarness = null;
		const _OwnAnswer = 'HTTP/1.1 418 Teapot\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

		suiteSetup(async function ()
		{
			tmpHarness = await fBoot();
			tmpHarness.Restify.on('upgrade', (pRequest, pSocket) =>
			{
				if (pRequest.url === '/hold')
				{
					// Holds the socket and never puts an error handler on it, as a careless WebSocket endpoint might.
					return;
				}
				pSocket.end(_OwnAnswer);
			});
		});

		suiteTeardown(async function ()
		{
			if (tmpHarness)
			{
				await tmpHarness.Close();
			}
		});

		test('the refusal stands aside and the consumer answers alone', async function ()
		{
			let tmpAnswer = await fRaw(tmpHarness.Port, fUpgradeRequest('/'));
			Expect(tmpAnswer.Text).to.equal(_OwnAnswer);
			Expect(tmpHarness.Logged.some((pLine) => pLine.indexOf('refused an upgrade request') >= 0)).to.equal(false);
		});

		test('a reset on a socket the consumer holds still does not stop the process', async function ()
		{
			await fRaw(tmpHarness.Port, fUpgradeRequest('/hold'), { ResetAfterMs: 50 });
			await fSleep(200);
			let tmpAfter = await fGet(tmpHarness.Port, '/');
			Expect(tmpAfter.Status).to.equal(200);
		});
	});

	suite('A consumer that listens on the http server under restify', function ()
	{
		// The usual WebSocket setup, and how Ultravisor, retold-manager and retold-remote serve theirs: a ws server in
		// noServer mode fed from the http server's own 'upgrade' event, attached after listen. Restify's forwarding
		// listener on the http server runs before it, so the refusal hears about the upgrade first and has to stand aside.
		// This stand-in writes a 101 straight to the socket as ws does. On /ws it then sends some text and closes; on
		// /ws-hold it keeps the socket open and echoes what the client sends, as a live WebSocket would.
		let tmpHarness = null;
		const _Switching = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n';
		const _Greeting = 'hello';

		suiteSetup(async function ()
		{
			tmpHarness = await fBoot();
			tmpHarness.Restify.server.on('upgrade', (pRequest, pSocket) =>
			{
				if (pRequest.url === '/ws-hold')
				{
					pSocket.on('error', () => { });
					pSocket.write(_Switching);
					pSocket.on('data', (pChunk) => pSocket.write(pChunk));
					return;
				}
				if (pRequest.url !== '/ws')
				{
					// Ignores every other path, as retold-manager's and retold-remote's handlers do, and never puts an error
					// handler on the socket.
					return;
				}
				pSocket.write(_Switching);
				pSocket.end(_Greeting);
			});
		});

		suiteTeardown(async function ()
		{
			if (tmpHarness)
			{
				await tmpHarness.Close();
			}
		});

		test('the refusal stands aside and the consumer completes the upgrade alone', async function ()
		{
			let tmpAnswer = await fRaw(tmpHarness.Port, fUpgradeRequest('/ws'));
			Expect(tmpAnswer.Text).to.equal(_Switching + _Greeting);
			Expect(tmpAnswer.Text.indexOf('400 Bad Request'), 'the refusal answered an upgrade the consumer serves').to.equal(-1);
			Expect(tmpHarness.Logged.some((pLine) => pLine.indexOf('refused an upgrade request') >= 0)).to.equal(false);
		});

		test('a reset on a socket the consumer ignores does not stop the process', async function ()
		{
			await fRaw(tmpHarness.Port, fUpgradeRequest('/not-the-socket'), { ResetAfterMs: 50 });
			await fSleep(200);
			let tmpAfter = await fGet(tmpHarness.Port, '/');
			Expect(tmpAfter.Status).to.equal(200);
		});

		test('a socket the consumer took stays open past the linger limit and still carries data both ways', async function ()
		{
			// The linger limit belongs to sockets the refusal answered. Applied to one it stood aside for, it would cut
			// every WebSocket off after LINGER_MS.
			this.timeout(libUpgradeRefusal.LINGER_MS + 5000);
			let tmpResult = await new Promise((resolve) =>
			{
				let tmpText = '';
				let tmpClosed = false;
				let tmpClient = libNet.connect({ host: '127.0.0.1', port: tmpHarness.Port }, () =>
				{
					tmpClient.write(fUpgradeRequest('/ws-hold'));
					setTimeout(() =>
					{
						let tmpServerEntry = tmpHarness.ServerSockets[tmpClient.localPort];
						let tmpServerClosed = !tmpServerEntry || !!tmpServerEntry.ClosedAt;
						let tmpBefore = tmpText;
						tmpClient.write('ping');
						setTimeout(() =>
						{
							let tmpOutcome = { Before: tmpBefore, After: tmpText, ClientClosed: tmpClosed, ServerClosed: tmpServerClosed };
							tmpClient.destroy();
							resolve(tmpOutcome);
						}, 300);
					}, libUpgradeRefusal.LINGER_MS + 500);
				});
				tmpClient.on('data', (pChunk) => { tmpText += pChunk; });
				tmpClient.on('close', () => { tmpClosed = true; });
				tmpClient.on('error', () => { });
			});
			Expect(tmpResult.Before, 'only the 101 arrived before the echo').to.equal(_Switching);
			Expect(tmpResult.ServerClosed, 'the server closed a socket the consumer took').to.equal(false);
			Expect(tmpResult.ClientClosed, 'the client saw the connection close').to.equal(false);
			Expect(tmpResult.After, 'the echo came back after the linger limit').to.equal(_Switching + 'ping');
		});
	});

	suite('handleUpgrades on', function ()
	{
		test('the refusal is not mounted: restify routes upgrades itself and the consumer owns them', function ()
		{
			let tmpFable = new libFable({ Product: 'OratorRestify-UpgradeTests', LogStreams: [] });
			tmpFable.serviceManager.addServiceType('OratorServiceServer', libOratorServiceServerRestify);
			let tmpServiceServer = tmpFable.serviceManager.instantiateServiceProvider('OratorServiceServer', { RestifyConfiguration: { handleUpgrades: true } });
			Expect(tmpServiceServer.UpgradesRefused).to.equal(false);
			Expect(tmpServiceServer.server.listenerCount('upgrade')).to.equal(0);
			// Restify reads the option for truthiness, so a string or number from a config file turns its upgrade routing on
			// too, and the refusal must not claim to be mounted.
			['true', 1].forEach((pValue) =>
			{
				let tmpTruthy = tmpFable.serviceManager.instantiateServiceProvider('OratorServiceServer', { RestifyConfiguration: { handleUpgrades: pValue } });
				Expect(tmpTruthy.UpgradesRefused, 'handleUpgrades ' + JSON.stringify(pValue)).to.equal(false);
				Expect(tmpTruthy.server.listenerCount('upgrade'), 'handleUpgrades ' + JSON.stringify(pValue)).to.equal(0);
			});
		});

		test('handleUpgrades set false explicitly mounts it, from the options or the fable settings', function ()
		{
			let tmpFable = new libFable({ Product: 'OratorRestify-UpgradeTests', LogStreams: [], RestifyConfiguration: { strictNext: true, handleUpgrades: false } });
			tmpFable.serviceManager.addServiceType('OratorServiceServer', libOratorServiceServerRestify);
			let tmpFromSettings = tmpFable.serviceManager.instantiateServiceProvider('OratorServiceServer', {});
			Expect(tmpFromSettings.UpgradesRefused).to.equal(true);
			let tmpFromOptions = tmpFable.serviceManager.instantiateServiceProvider('OratorServiceServer', { RestifyConfiguration: { handleUpgrades: false } });
			Expect(tmpFromOptions.UpgradesRefused).to.equal(true);
		});
	});

	suite('refuseUpgrade on stand-in sockets', function ()
	{
		test('puts an error handler on the socket before anything else, and never throws', function ()
		{
			let tmpCalls = [];
			let tmpSocket = /** @type {any} */ (new libEvents.EventEmitter());
			tmpSocket.destroyed = false;
			tmpSocket.resume = () => tmpCalls.push('resume');
			tmpSocket.end = (pText) => { tmpCalls.push('end'); Expect(tmpSocket.listenerCount('error')).to.equal(1); Expect(pText).to.equal(libUpgradeRefusal.REFUSAL); };
			tmpSocket.destroy = () => tmpCalls.push('destroy');
			libUpgradeRefusal.refuseUpgrade(tmpSocket);
			Expect(tmpCalls).to.deep.equal(['resume', 'end']);
			tmpSocket.emit('error', new Error('ECONNRESET'));
			tmpSocket.emit('close');

			let tmpGone = /** @type {any} */ (new libEvents.EventEmitter());
			tmpGone.destroyed = true;
			tmpGone.end = () => { throw new Error('must not write to a destroyed socket'); };
			libUpgradeRefusal.refuseUpgrade(tmpGone);
			Expect(tmpGone.listenerCount('error')).to.equal(1);

			let tmpBusy = /** @type {any} */ (new libEvents.EventEmitter());
			tmpBusy.destroyed = false;
			tmpBusy._httpMessage = { writableFinished: false };
			let tmpBusyCalls = [];
			tmpBusy.end = () => tmpBusyCalls.push('end');
			tmpBusy.destroy = () => tmpBusyCalls.push('destroy');
			libUpgradeRefusal.refuseUpgrade(tmpBusy);
			Expect(tmpBusyCalls, 'a socket with a response still being written is closed, not answered').to.deep.equal(['destroy']);

			let tmpBroken = /** @type {any} */ (new libEvents.EventEmitter());
			tmpBroken.destroyed = false;
			let tmpBrokenDestroyed = false;
			tmpBroken.resume = () => { throw new Error('boom'); };
			tmpBroken.destroy = () => { tmpBrokenDestroyed = true; };
			libUpgradeRefusal.refuseUpgrade(tmpBroken);
			Expect(tmpBrokenDestroyed).to.equal(true);

			libUpgradeRefusal.refuseUpgrade(null);
			Expect(libUpgradeRefusal.mount(null)).to.equal(false);
		});

		test('mount counts the http server listeners present when it mounts as restify\'s, and stands aside for any added later', function ()
		{
			let fSocket = (pCalls) =>
			{
				let tmpSocket = /** @type {any} */ (new libEvents.EventEmitter());
				tmpSocket.destroyed = false;
				tmpSocket.resume = () => pCalls.push('resume');
				tmpSocket.end = () => pCalls.push('end');
				tmpSocket.destroy = () => pCalls.push('destroy');
				return tmpSocket;
			};
			let tmpRestify = /** @type {any} */ (new libEvents.EventEmitter());
			tmpRestify.server = new libEvents.EventEmitter();
			// Restify's forwarding listener, there before the refusal mounts.
			tmpRestify.server.on('upgrade', (pRequest, pSocket, pHead) => tmpRestify.emit('upgrade', pRequest, pSocket, pHead));
			Expect(libUpgradeRefusal.mount(tmpRestify)).to.equal(true);

			let tmpRefusedCalls = [];
			tmpRestify.server.emit('upgrade', { url: '/' }, fSocket(tmpRefusedCalls), Buffer.alloc(0));
			Expect(tmpRefusedCalls, 'with only restify\'s listener on the http server the upgrade is refused').to.deep.equal(['resume', 'end']);

			let tmpConsumerSaw = 0;
			tmpRestify.server.on('upgrade', () => { tmpConsumerSaw++; });
			let tmpStoodAsideCalls = [];
			let tmpStoodAsideSocket = fSocket(tmpStoodAsideCalls);
			tmpRestify.server.emit('upgrade', { url: '/' }, tmpStoodAsideSocket, Buffer.alloc(0));
			Expect(tmpStoodAsideCalls, 'with a consumer on the http server the refusal writes nothing').to.deep.equal([]);
			// The error handler and nothing else: no close watcher, so no linger timer was armed for it either.
			Expect(tmpStoodAsideSocket.eventNames(), 'standing aside only guards the socket').to.deep.equal(['error']);
			Expect(tmpStoodAsideSocket.listenerCount('error'), 'standing aside still guards the socket').to.equal(1);
			Expect(tmpConsumerSaw).to.equal(1);

			// A restify server with no http server under it (a stand-in) still mounts and refuses.
			let tmpBare = /** @type {any} */ (new libEvents.EventEmitter());
			Expect(libUpgradeRefusal.mount(tmpBare)).to.equal(true);
			let tmpBareCalls = [];
			tmpBare.emit('upgrade', { url: '/' }, fSocket(tmpBareCalls), Buffer.alloc(0));
			Expect(tmpBareCalls).to.deep.equal(['resume', 'end']);
		});
	});
});
