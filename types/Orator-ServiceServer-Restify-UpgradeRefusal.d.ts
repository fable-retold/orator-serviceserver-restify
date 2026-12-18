/**
 * Listen for upgrade requests on a restify server built with handleUpgrades off, and refuse each one that no other
 * listener takes. Mount it as soon as the restify server is created: the 'upgrade' listeners the http server has at
 * that moment are taken to be restify's own.
 *
 * @param {any} pRestifyServer - the restify server (OratorServiceServerRestify.server)
 * @param {any} [pLog] - a fable log; each refusal is logged at info with the method, path and Upgrade value
 * @return {boolean} whether the listener was mounted
 */
export function mount(pRestifyServer: any, pLog?: any): boolean;
/**
 * Answer one upgrade request with the refusal and close its socket. Never throws.
 *
 * @param {any} pSocket - the socket Node handed over with the 'upgrade' event
 */
export function refuseUpgrade(pSocket: any): void;
export const REFUSAL: string;
export const LINGER_MS: 5000;
//# sourceMappingURL=Orator-ServiceServer-Restify-UpgradeRefusal.d.ts.map