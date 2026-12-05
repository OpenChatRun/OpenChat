/** HTTPS only, for a year, on this host. Not includeSubDomains: the operator's other hosts are not ours to decide. */
export const HSTS = 'max-age=31536000';

/** Plain HTTP is allowed only on the developer's own machine, as `wrangler dev` serves it. */
export const isLocalHost = (hostname: string) =>
  hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]';
