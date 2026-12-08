import { isIP } from 'node:net';

const WILDCARDS = new Set(['0.0.0.0', '::', '[::]', '::0', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '*']);

/**
 * Validates a listener bind address from env. Refuses unset, empty, wildcard
 * (all-interfaces) and non-literal values. Returns the literal address.
 */
export function validateBind(name: string, value: string | undefined): string {
  if (value === undefined || value.trim() === '') {
    throw new Error(`${name} is not set; refusing to start (set it to 127.0.0.1)`);
  }
  const v = value.trim().replace(/^\[(.*)\]$/, '$1');
  if (WILDCARDS.has(v) || WILDCARDS.has(value.trim())) {
    throw new Error(`${name}=${value} binds all interfaces; refusing to start`);
  }
  if (isIP(v) === 0) throw new Error(`${name}=${value} is not a literal IP address; refusing to start`);
  if (isIP(v) === 6 && /^0*:?(0*:)*0*$/.test(v)) throw new Error(`${name}=${value} binds all interfaces; refusing to start`);
  return v;
}

export function validatePort(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name}=${value} is not a valid port`);
  return n;
}

/** True for 127.0.0.0/8 and ::1. */
export function isLoopbackBind(addr: string): boolean {
  return addr === '::1' || /^127\./.test(addr) || /^::ffff:127\./i.test(addr);
}
