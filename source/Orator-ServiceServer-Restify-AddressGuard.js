/**
* Answer a request whose address restify cannot read with a 400, before anything else sees it.
*
* Restify reads the address of a request when somebody asks for a part of it, and throws if it cannot. Restify 11 asks in
* its router, where nothing catches that, so one signed-out request line such as "GET http://[::1/x HTTP/1.1" stopped
* the process (reproduced against 2.0.14 on 2027-01-01). Restify 12 catches it in the router, but the pre() handlers of
* an app run before that: one that asks for the path still stops the process. There it takes no broken address either,
* because restify 12 reads none with a host in it ("GET http://example.com/x HTTP/1.1").
*
* So the service server asks first. What restify reads goes on untouched; restify keeps what it has read, so nothing is
* read twice.
*
* @license MIT
*
* @author Steven Velozo <steven@velozo.com>
*/

const _BODY = JSON.stringify({ Error: 'Malformed request path.' });

/**
 * Ask restify for the address of every request, before the handlers of the app, and answer the ones it cannot read.
 * Mount it as soon as the restify server is created, so that it runs first.
 *
 * @param {any} pRestifyServer - the restify server (OratorServiceServerRestify.server)
 * @param {any} [pLog] - a fable log; each refused request is logged at info, without its address
 * @return {void}
 */
function mount(pRestifyServer, pLog)
{
	pRestifyServer.first((pRequest, pResponse) =>
	{
		try
		{
			pRequest.getUrl();
			return true;
		}
		catch (pError)
		{
			try
			{
				pResponse.writeHead(400, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(_BODY), 'Connection': 'close' });
				pResponse.end(_BODY);
			}
			catch (pIgnore)
			{
				// With handleUpgrades on, the response to an upgrade request takes no headers.
				pRequest.socket.destroy();
			}
			if (pLog && (typeof pLog.info === 'function'))
			{
				// Without the address: it can hold a token, and an app that keeps those out of its log does not see this line.
				pLog.info(`Orator-ServiceServer-Restify: refused a ${pRequest.method} request with an address that cannot be read (${String(pRequest.url).length} characters).`);
			}
			return false;
		}
	});
}

module.exports = { mount: mount, ANSWER: _BODY };
