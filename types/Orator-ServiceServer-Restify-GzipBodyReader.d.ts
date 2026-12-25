/**
 * Put the gzip reader in front of restify's body reader.
 *
 * @param {Function} fRestifyReadBody - restify's reader, the first of the handlers its body parser is made of
 * @param {Record<string, any>} pOptions - the options of the body parser
 * @return {any} the handler to use in its place
 */
export function guard(fRestifyReadBody: Function, pOptions: Record<string, any>): any;
/**
 * What a maxUnpackedBodySize option comes down to. Text counts when it is a number, as from an environment variable.
 * Anything that is not a size leaves the default in place, so a mistake in a setting never takes the limit away.
 *
 * @param {any} [pSize] - the option: a number of bytes, or 0 for no limit
 * @return {number} the most bytes a body may unpack to; "no limit" is the longest text node can hold, about 512 MB
 */
export function unpackedLimit(pSize?: any): number;
export const MAX_UNPACKED_BODY_SIZE: number;
//# sourceMappingURL=Orator-ServiceServer-Restify-GzipBodyReader.d.ts.map