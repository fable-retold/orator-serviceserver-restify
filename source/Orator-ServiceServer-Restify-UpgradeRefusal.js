/**
* Refuse protocol upgrades (WebSocket, h2c) on a restify server that does not handle them.
*
* Restify built with handleUpgrades off, which is its default, still forwards Node's 'upgrade' event to its own
* emitter. Node hands the socket over at that point and has already taken its request parsing and its socket error
* handler off it. With nobody listening on the restify side the socket hangs open, and a client that resets it raises
* an 'error' event nobody handles, which stops the process. One request carrying "Connection: Upgrade" and an Upgrade
* header followed by a reset was enough (reproduced against 2.0.12 on 2026-12-14).
*
* Built with handleUpgrades on, restify instead sends the request through the normal router with its own upgrade
* response, whose writeHead(code, reason) asserts its second argument is a string. Any handler that calls
* writeHead(code, headersObject) then throws outside every catch. That stopped plansheet prod on 2026-12-11 and
* 2026-12-12 (plansheet WI #635). The fix there is handleUpgrades off plus this listener.
*
* So the service server mounts this listener whenever handleUpgrades is off. It puts an error handler back on the
* socket first, answers a 400 with "Connection: close", reads and discards anything the client still sends, and
* closes. When an earlier response on the same connection is still being written, it closes the connection without
* answering, so the 400 never lands in front of that response or inside its body.
*
* A consumer that serves an upgrade (a WebSocket endpoint) registers its own 'upgrade' listener and this one stands
* aside: two listeners would both write to the same socket. The consumer may listen on the restify server or on the
* http server under it (OratorServiceServerRestify.server.server). The second is the usual WebSocket setup, a ws server
* in noServer mode fed from the http server's 'upgrade' event, and it is how Ultravisor, retold-manager and
* retold-remote serve theirs. Restify's own forwarding listener on the http server runs first, so without looking there
* this listener would answer 400 before the WebSocket code saw the socket. Standing aside still leaves an error handler
* on the socket, so a reset cannot stop the process whatever the other listener does.
*
* @license MIT
*
* @author Steven Velozo <steven@velozo.com>
*/

const _BODY = 'This server does not accept protocol upgrades.\n';

// The whole answer, written straight to the socket: there is no response object on an upgrade.
const REFUSAL = 'HTTP/1.1 400 Bad Request\r\n'
	+ 'Connection: close\r\n'
	+ 'Content-Type: text/plain; charset=utf-8\r\n'
	+ 'Content-Length: ' + Buffer.byteLength(_BODY) + '\r\n'
	+ '\r\n'
	+ _BODY;

// How long a refused socket may stay open waiting for the client to close its side. A hard limit, not an idle
// timeout, so a client that keeps sending bytes cannot hold the socket either.
const LINGER_MS = 5000;

// Swallows a socket error. Node took its own handler off the socket when it handed it over.
function fIgnoreSocketError() { }

/**
 * Answer one upgrade request with the refusal and close its socket. Never throws.
 *
 * @param {any} pSocket - the socket Node handed over with the 'upgrade' event
 */
function refuseUpgrade(pSocket)
{
	if (!pSocket || (typeof pSocket.on !== 'function'))
	{
		return;
	}
	// First, before anything can fail.
	pSocket.on('error', fIgnoreSocketError);
	let tmpTimer = null;
	try
	{
		if (pSocket.destroyed)
		{
			return;
		}
		// A response to an earlier request on this connection is still being written: the client pipelined the
		// upgrade behind it, or sent it before that answer finished. Node parses the upgrade as soon as it arrives, so
		// writing the 400 now would land in front of that response or in the middle of its body. Close the connection
		// instead and let the client see the cut. Node keeps the response being written on the socket as _httpMessage.
		let tmpInFlight = pSocket._httpMessage;
		if (tmpInFlight && !tmpInFlight.writableFinished)
		{
			pSocket.destroy();
			return;
		}
		tmpTimer = setTimeout(() => pSocket.destroy(), LINGER_MS);
		if (typeof tmpTimer.unref === 'function')
		{
			tmpTimer.unref();
		}
		pSocket.once('close', () => clearTimeout(tmpTimer));
		// Read and discard whatever follows the headers. Closing a socket with unread data in it sends a reset, and a
		// reset can reach the client before the answer does.
		pSocket.resume();
		pSocket.end(REFUSAL);
	}
	catch (pError)
	{
		clearTimeout(tmpTimer);
		try
		{
			pSocket.destroy();
		}
		catch (pIgnore)
		{
			// The socket is already gone.
		}
	}
}

/**
 * Listen for upgrade requests on a restify server built with handleUpgrades off, and refuse each one that no other
 * listener takes. Mount it as soon as the restify server is created: the 'upgrade' listeners the http server has at
 * that moment are taken to be restify's own.
 *
 * @param {any} pRestifyServer - the restify server (OratorServiceServerRestify.server)
 * @param {any} [pLog] - a fable log; each refusal is logged at info with the method, path and Upgrade value
 * @return {boolean} whether the listener was mounted
 */
function mount(pRestifyServer, pLog)
{
	if (!pRestifyServer || (typeof pRestifyServer.on !== 'function') || (typeof pRestifyServer.listenerCount !== 'function'))
	{
		return false;
	}
	// The http server under restify, and how many 'upgrade' listeners it has before any consumer code has run: restify's
	// forwarding listener, which is how this one hears about the upgrade at all. Any listener past that count belongs to
	// a consumer.
	let tmpHttpServer = pRestifyServer.server;
	let fHttpListenerCount = () =>
	{
		return (tmpHttpServer && (typeof tmpHttpServer.listenerCount === 'function')) ? tmpHttpServer.listenerCount('upgrade') : 0;
	};
	let tmpRestifyHttpListenerCount = fHttpListenerCount();
	pRestifyServer.on('upgrade', (pRequest, pSocket) =>
	{
		// Another listener, on the restify server or on the http server under it, serves or refuses this upgrade itself.
		// Leave the socket to it, guarded.
		if ((pRestifyServer.listenerCount('upgrade') > 1) || (fHttpListenerCount() > tmpRestifyHttpListenerCount))
		{
			if (pSocket && (typeof pSocket.on === 'function'))
			{
				try
				{
					pSocket.on('error', fIgnoreSocketError);
				}
				catch (pIgnore)
				{
					// Never throw from the upgrade listener.
				}
			}
			return;
		}
		refuseUpgrade(pSocket);
		if (pLog && (typeof pLog.info === 'function'))
		{
			try
			{
				let tmpHeaders = (pRequest && pRequest.headers) || {};
				pLog.info('Orator-ServiceServer-Restify: refused an upgrade request: ' + String((pRequest && pRequest.method) || '').slice(0, 12)
					+ ' ' + String((pRequest && pRequest.url) || '').slice(0, 200)
					+ ' (Upgrade: ' + String(tmpHeaders.upgrade || '').slice(0, 40) + ')');
			}
			catch (pIgnore)
			{
				// Never throw from the upgrade listener.
			}
		}
	});
	return true;
}

module.exports = { mount: mount, refuseUpgrade: refuseUpgrade, REFUSAL: REFUSAL, LINGER_MS: LINGER_MS };
