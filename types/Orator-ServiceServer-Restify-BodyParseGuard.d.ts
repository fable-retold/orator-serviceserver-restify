/**
 * Put the guard around restify's body parser.
 *
 * @param {Function} fRestifyParseBody - restify's parser, the second of the handlers its body parser is made of
 * @return {any} the handler to use in its place
 */
export function guard(fRestifyParseBody: Function): any;
//# sourceMappingURL=Orator-ServiceServer-Restify-BodyParseGuard.d.ts.map