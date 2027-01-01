/**
* Read gzip request bodies for restify's body parser, so that a bad one gets a 400 instead of stopping the process.
*
* Restify's own reader (lib/plugins/bodyReader.js in 11.1.0) unpacks a body labelled "Content-Encoding: gzip" with a
* zlib stream and never listens for that stream's errors. A body that is not gzip, a body that was cut off, and the
* label with no body at all each raise an 'error' event nobody handles, which stops the process. One signed-out request
* was enough, and where the parser is mounted for every route a GET was (reproduced against 2.0.13 on 2026-12-25).
* Listening for the error would not have been enough either: restify goes on when the stream ends, which a stream that
* failed never does, so the request would have hung.
*
* Restify 12 answers such a body with a 400 itself. This reader stays for the limit described below: without a
* maxBodySize, which is the default here, restify unpacks as much as comes.
*
* So the service server puts this reader in front of restify's. It takes the requests whose body restify would unpack
* and passes every other one on untouched. It collects the body as it was sent and unpacks it once all of it is there,
* in one call that comes back once, with the data or with an error.
*
* It also limits what a body may unpack to. Restify's maxBodySize counts the bytes as they were sent, and gzip packs up
* to about 1,030 times, so 32 KB became 32 MiB in memory and nothing stopped a bigger one.
*
* @license MIT
*
* @author Steven Velozo <steven@velozo.com>
*/

const libBuffer = require('buffer');
const libCrypto = require('crypto');
const libZlib = require('zlib');

const libRestifyErrors = require('restify-errors');

// How many bytes a gzip body may unpack to when nobody says otherwise. JSON.parse can take 28 times the size of its text
// (nested empty arrays, measured on node 22), so one body of this size still fits a process with a heap of 700 MB. One
// of 32 MiB would not.
const MAX_UNPACKED_BODY_SIZE = 16 * 1024 * 1024;

/**
 * What a maxUnpackedBodySize option comes down to. Text counts when it is a number, as from an environment variable.
 * Anything that is not a size leaves the default in place, so a mistake in a setting never takes the limit away.
 *
 * @param {any} [pSize] - the option: a number of bytes, or 0 for no limit
 * @return {number} the most bytes a body may unpack to; "no limit" is the longest text node can hold, about 512 MB
 */
function unpackedLimit(pSize)
{
	let tmpSize = ((typeof pSize === 'string') && pSize.trim()) ? Number(pSize) : pSize;
	if ((typeof tmpSize !== 'number') || !(tmpSize >= 0))
	{
		return MAX_UNPACKED_BODY_SIZE;
	}
	let tmpLongestText = libBuffer.constants.MAX_STRING_LENGTH;
	return (tmpSize === 0) ? tmpLongestText : Math.min(Math.max(Math.floor(tmpSize), 1), tmpLongestText);
}

// Whether restify's reader would unpack the body of this request. These are its own conditions.
function isUnpacked(pRequest)
{
	if (pRequest._readBody || (pRequest.headers['content-encoding'] !== 'gzip'))
	{
		return false;
	}
	let tmpContentType = pRequest.contentType();
	return (tmpContentType !== 'multipart/form-data') && (tmpContentType !== 'application/octet-stream')
		&& ((pRequest.getContentLength() !== 0) || pRequest.isChunked());
}

// Whether restify hands the body of this content type on as text. For any other type it is a Buffer.
function isText(pContentType)
{
	return !pContentType || (pContentType === 'application/json') || (pContentType === 'application/x-www-form-urlencoded')
		|| (pContentType.slice(0, 5) === 'text/');
}

/**
 * Put the gzip reader in front of restify's body reader.
 *
 * @param {Function} fRestifyReadBody - restify's reader, the first of the handlers its body parser is made of
 * @param {Record<string, any>} pOptions - the options of the body parser
 * @return {any} the handler to use in its place
 */
function guard(fRestifyReadBody, pOptions)
{
	let tmpMaxBodySize = pOptions.maxBodySize || 0;
	let tmpMaxUnpackedSize = unpackedLimit(pOptions.maxUnpackedBodySize);

	// Restify labels the timer of a handler with its name, so this keeps the name of the reader it stands in for.
	return function readBody(pRequest, pResponse, fNext)
	{
		if (!isUnpacked(pRequest))
		{
			return fRestifyReadBody(pRequest, pResponse, fNext);
		}
		// Restify's own mark, so a second body parser on this request does not wait for a body that was read already.
		pRequest._readBody = true;
		pRequest.body = Buffer.alloc(0);

		let tmpChunks = [];
		let tmpSentSize = 0;
		let fIsTooBig = () => (tmpMaxBodySize && (tmpSentSize > tmpMaxBodySize));

		// The request breaks off or arrives whole, whichever comes first, and only that one calls fNext. A client that
		// hangs up once its request is here changes nothing: the route still gets the whole body, as it does a plain one.
		let tmpSettled = false;
		let fBreakOff = (pError) =>
		{
			if (tmpSettled)
			{
				return;
			}
			tmpSettled = true;
			return fNext(pError);
		};
		pRequest.once('error', fBreakOff);
		pRequest.once('aborted', fBreakOff);
		pResponse.once('close', fBreakOff);

		pRequest.on('data', (pChunk) =>
		{
			tmpSentSize += pChunk.length;
			if (fIsTooBig())
			{
				// Read the rest without keeping it, so the client is done sending when its answer comes.
				tmpChunks = [];
				return;
			}
			tmpChunks.push(pChunk);
		});
		pRequest.once('end', () =>
		{
			if (tmpSettled)
			{
				return;
			}
			tmpSettled = true;

			let tmpIsText = isText(pRequest.contentType());
			if (fIsTooBig())
			{
				return fNext(new libRestifyErrors.PayloadTooLargeError(`Request body size exceeds ${tmpMaxBodySize}`));
			}
			if (tmpSentSize === 0)
			{
				// Nothing was sent, so there is nothing to unpack. This is what restify makes of an empty plain body.
				pRequest.body = tmpIsText ? '' : pRequest.body;
				return fNext();
			}

			let tmpSent = Buffer.concat(tmpChunks, tmpSentSize);
			tmpChunks = [];
			libZlib.gunzip(tmpSent, { maxOutputLength: tmpMaxUnpackedSize }, (/** @type {NodeJS.ErrnoException | null} */ pError, pUnpacked) =>
			{
				if (pError && (pError.code === 'ERR_BUFFER_TOO_LARGE'))
				{
					return fNext(new libRestifyErrors.PayloadTooLargeError(`Request body unpacks to more than ${tmpMaxUnpackedSize} bytes`));
				}
				if (pError)
				{
					return fNext(new libRestifyErrors.InvalidContentError('%s', `Invalid gzip body: ${pError.message}`));
				}
				pRequest.body = tmpIsText ? pUnpacked.toString('utf8') : pUnpacked;

				// Content-MD5 is about the bytes as they were sent. Restify does not check it for a body with nothing in it.
				let tmpExpectedDigest = pRequest.headers['content-md5'];
				if (tmpExpectedDigest && (pUnpacked.length > 0))
				{
					let tmpDigest = libCrypto.createHash('md5').update(tmpSent).digest('base64');
					if (tmpDigest !== tmpExpectedDigest)
					{
						return fNext(new libRestifyErrors.BadDigestError("Content-MD5 '%s' didn't match '%s'", tmpExpectedDigest, tmpDigest));
					}
				}
				return fNext();
			});
		});
		pRequest.resume();
	};
}

module.exports = { guard: guard, unpackedLimit: unpackedLimit, MAX_UNPACKED_BODY_SIZE: MAX_UNPACKED_BODY_SIZE };
