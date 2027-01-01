/**
* Address tests for Orator ServiceServer Restify
*
* What restify makes of the address of a request decides which route runs, so these tests hold it in place. They were
* written with the step from restify 11 to 12 (2.1.0): up to then one address that could not be read stopped the process.
* See "Restify 11 and 12" in docs/configuration.md.
*
* The module works with both versions. The tests about the differences run with restify 12, which an install brings. To
* run the rest with restify 11: npm install --no-save restify@11, then npm test.
*
* The requests go out over raw sockets, because an HTTP client tidies most of these addresses up before it sends them.
* An uncaught throw in the server fails the running test, because Mocha reports an uncaught exception against it.
*
* @license     MIT
*
* @author      Steven Velozo <steven@velozo.com>
*/

const Chai = require('chai');
const Expect = Chai.expect;

const libFable = require('fable');
const libNet = require('net');

const libOratorServiceServerRestify = require('../source/Orator-ServiceServer-Restify.js');

const _IsRestify12 = (parseInt(require('restify/package.json').version, 10) >= 12);

// Addresses no version of restify can read.
const _Unreadable = ['http://[::1/x', 'http://[x/', 'HTTP://[::1/1.0/Items'];

suite('Orator-ServiceServer-Restify addresses', function ()
{
	let _ServiceServer = null;
	let _Logged = [];

	// Send one request line; the status and the parsed answer.
	let fAsk = (pTarget) => new Promise((resolve, reject) =>
	{
		let tmpText = '';
		let tmpSocket = libNet.connect({ host: '127.0.0.1', port: _ServiceServer.server.address().port }, () =>
		{
			tmpSocket.write(`GET ${pTarget} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
		});
		tmpSocket.setTimeout(3000, () => tmpSocket.destroy());
		tmpSocket.on('data', (pChunk) => { tmpText += pChunk; });
		tmpSocket.on('error', reject);
		tmpSocket.on('close', () =>
		{
			let tmpStatus = /^HTTP\/1\.1 (\d{3}) /.exec(tmpText);
			if (!tmpStatus)
			{
				return reject(new Error(`no answer to GET ${pTarget}`));
			}
			return resolve({ Status: Number(tmpStatus[1]), Answer: JSON.parse(tmpText.slice(tmpText.indexOf('\r\n\r\n') + 4)) });
		});
	});

	// The route that ran for an address, with what it was given; or the status when none did.
	let fRoute = async (pTarget) =>
	{
		let tmpResult = await fAsk(pTarget);
		return (tmpResult.Status === 200) ? tmpResult.Answer : tmpResult.Status;
	};

	suiteSetup(function (fDone)
	{
		let tmpFable = new libFable({ Product: 'OratorRestify-AddressTests', LogStreams: [] });
		tmpFable.log.info = (pMessage) => { _Logged.push(String(pMessage)); };
		tmpFable.serviceManager.addServiceType('OratorServiceServer', libOratorServiceServerRestify);
		_ServiceServer = tmpFable.serviceManager.instantiateServiceProvider('OratorServiceServer', {});
		let fEcho = (pRequest, pResponse, fNext) =>
		{
			pResponse.send({ Route: pRequest.route.path, Path: pRequest.getPath(), Parameters: pRequest.params });
			return fNext();
		};
		_ServiceServer.get('/1.0/Items', fEcho);
		_ServiceServer.get('/1.0/Items/:Filter/:Begin/:Cap', fEcho);
		_ServiceServer.get('/files/*', fEcho);
		_ServiceServer.server.listen(0, '127.0.0.1', fDone);
	});

	suiteTeardown(function (fDone)
	{
		_ServiceServer.server.close(() => fDone());
	});

	test('an address that cannot be read gets a 400, and the server goes on', async function ()
	{
		for (let tmpTarget of _Unreadable)
		{
			_Logged = [];
			Expect(await fAsk(tmpTarget), tmpTarget).to.deep.equal({ Status: 400, Answer: JSON.parse(libOratorServiceServerRestify.AddressGuard.ANSWER) });
			Expect(_Logged, tmpTarget).to.have.lengthOf(1);
			Expect(_Logged[0]).to.contain('refused a GET request');
			Expect(_Logged[0], 'an address can hold a token').to.not.contain(tmpTarget);
			Expect((await fAsk('/1.0/Items')).Status, 'the next request after ' + tmpTarget).to.equal(200);
		}
	});

	test('it reaches no handler of the app, also none that runs before the router and asks for the path', async function ()
	{
		let tmpPaths = [];
		_ServiceServer.pre((pRequest, pResponse, fNext) => { tmpPaths.push(pRequest.getPath()); return fNext(); });
		for (let tmpTarget of _Unreadable)
		{
			Expect((await fAsk(tmpTarget)).Status, tmpTarget).to.equal(400);
		}
		Expect((await fAsk('/1.0/Items?a=b')).Status).to.equal(200);
		Expect(tmpPaths).to.deep.equal(['/1.0/Items']);
	});

	test('with handleUpgrades on, an upgrade request with such an address is closed, and the server goes on', async function ()
	{
		let tmpFable = new libFable({ Product: 'OratorRestify-AddressTests', LogStreams: [] });
		let tmpServer = new libOratorServiceServerRestify(tmpFable, { RestifyConfiguration: { handleUpgrades: true } }).server;
		tmpServer.get('/up', (pRequest, pResponse, fNext) => { pResponse.send({ Up: true }); return fNext(); });
		await new Promise((resolve) => tmpServer.listen(0, '127.0.0.1', () => resolve()));
		let tmpPort = tmpServer.address().port;
		let fSend = (pTarget, pHeaders) => new Promise((resolve, reject) =>
		{
			let tmpText = '';
			let tmpSocket = libNet.connect({ host: '127.0.0.1', port: tmpPort }, () => tmpSocket.write(`GET ${pTarget} HTTP/1.1\r\nHost: 127.0.0.1\r\n${pHeaders}\r\n`));
			tmpSocket.setTimeout(3000, () => reject(new Error('the connection stayed open')));
			tmpSocket.on('data', (pChunk) => { tmpText += pChunk; });
			tmpSocket.on('error', () => { });
			tmpSocket.on('close', () => resolve(tmpText));
		});
		await fSend(_Unreadable[0], 'Connection: Upgrade\r\nUpgrade: websocket\r\n');
		Expect(await fSend('/up', 'Connection: close\r\n')).to.contain('200 OK');
		await new Promise((resolve) => tmpServer.close(() => resolve()));
	});

	// What follows is how restify 12 reads an address.
	let fTestRestify12 = _IsRestify12 ? test : test.skip;

	fTestRestify12('an address with a host in it gets a 400', async function ()
	{
		Expect((await fAsk('http://x/1.0/Items')).Status).to.equal(400);
		Expect((await fAsk('https://127.0.0.1/1.0/Items?a=b')).Status).to.equal(400);
	});

	fTestRestify12('dots are resolved before the route is looked up, and getPath() says so', async function ()
	{
		let tmpItems = { Route: '/1.0/Items', Path: '/1.0/Items', Parameters: {} };
		for (let tmpTarget of ['/1.0/Items', '/x/../1.0/Items', '/x/%2e%2e/1.0/Items', '/./1.0/./Items', '/files/a/../../1.0/Items', '/../../1.0/Items'])
		{
			Expect(await fRoute(tmpTarget), tmpTarget).to.deep.equal(tmpItems);
		}
		// An encoded slash is part of a name, so nothing is resolved across it. A route that opens files has to look at it.
		Expect(await fRoute('/files/a/..%2Fb')).to.deep.equal({ Route: '/files/*', Path: '/files/a/..%2Fb', Parameters: { '*': 'a/../b' } });
	});

	test('a backslash is a slash', async function ()
	{
		Expect(await fRoute('/1.0\\Items')).to.deep.equal({ Route: '/1.0/Items', Path: '/1.0/Items', Parameters: {} });
	});

	fTestRestify12('a semicolon is a character like any other', async function ()
	{
		Expect((await fRoute('/1.0/Items/FBV~Title~LK~a;b/0/10')).Parameters).to.deep.equal({ Filter: 'FBV~Title~LK~a;b', Begin: '0', Cap: '10' });
		Expect(await fRoute('/1.0/Items;a=b')).to.equal(404);
	});

	test('a long parameter reaches its route, whole', async function ()
	{
		let tmpFilter = 'FBV~Title~LK~' + 'x'.repeat(5000);
		Expect((await fRoute(`/1.0/Items/${tmpFilter}/0/10`)).Parameters.Filter).to.equal(tmpFilter);
	});
});
