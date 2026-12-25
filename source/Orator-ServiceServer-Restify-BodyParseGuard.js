/**
* Answer a request whose body restify's parser throws on with a 400, so that it does not stop the process.
*
* Restify hands some request headers to its CSV package as they come, and the package throws for an option it does not
* take. X-Content-Columns always is one: it is a text, where the package wants a list. The exception comes up in the
* event that ends the body, where nothing catches it. So one signed-out request with "Content-Type: text/csv" and that
* header stopped the process (reproduced against 2.0.13 and restify 11.1.0 on 2026-12-25).
*
* A mistake in the CSV itself is something else. The package reports it and restify answers it, as before.
*
* @license MIT
*
* @author Steven Velozo <steven@velozo.com>
*/

const libRestifyErrors = require('restify-errors');

/**
 * Put the guard around restify's body parser.
 *
 * @param {Function} fRestifyParseBody - restify's parser, the second of the handlers its body parser is made of
 * @return {any} the handler to use in its place
 */
function guard(fRestifyParseBody)
{
	// Restify labels the timer of a handler with its name, so this keeps the name of the parser it stands in for.
	return function parseBody(pRequest, pResponse, fNext)
	{
		// The parser goes on or throws, whichever comes first, and only that one calls fNext.
		let tmpSettled = false;
		try
		{
			return fRestifyParseBody(pRequest, pResponse, (pError) =>
			{
				if (tmpSettled)
				{
					return;
				}
				tmpSettled = true;
				return fNext(pError);
			});
		}
		catch (pError)
		{
			// The route runs inside fNext. What it throws is not about the body, and goes the way it always went.
			if (tmpSettled)
			{
				throw pError;
			}
			tmpSettled = true;
			return fNext(new libRestifyErrors.InvalidContentError('%s', `Cannot parse the request body: ${pError.message}`));
		}
	};
}

module.exports = { guard: guard };
