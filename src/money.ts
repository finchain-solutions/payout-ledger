/** Money is bigint minor units everywhere. Floats never touch an amount. */
import { LedgerError } from "./errors.js";

const EXPONENTS: Record<string, number> = { JPY: 0, KRW: 0, USDC: 6, USDT: 6 };

export function exponent(currency: string): number {
  if (!/^[A-Z]{3,5}$/.test(currency)) throw new LedgerError(`Invalid currency: ${currency}`);
  return EXPONENTS[currency] ?? 2;
}

/** "19.99" USD -> 1999n. Rejects numbers, negative values and extra precision. */
export function toMinor(amount: unknown, currency: string): bigint {
  if (typeof amount !== "string") throw new LedgerError('Amounts are strings, e.g. "19.99"');
  const match = /^(\d{1,15})(?:\.(\d+))?$/.exec(amount.trim());
  if (!match) throw new LedgerError(`Invalid amount: ${amount}`);
  const exp = exponent(currency);
  const fraction = match[2] ?? "";
  if (fraction.length > exp) throw new LedgerError(`${currency} has at most ${exp} decimals: ${amount}`);
  return BigInt(match[1]!) * 10n ** BigInt(exp) + BigInt(fraction.padEnd(exp, "0") || "0");
}

export function format(minor: bigint, currency: string): string {
  const exp = exponent(currency);
  const sign = minor < 0n ? "-" : "";
  const digits = (minor < 0n ? -minor : minor).toString().padStart(exp + 1, "0");
  return exp === 0 ? sign + digits : `${sign}${digits.slice(0, -exp)}.${digits.slice(-exp)}`;
}

/** Basis points of an amount, rounded down: the remainder line of a flow absorbs the rounding. */
export function bps(amount: bigint, basisPoints: bigint): bigint {
  return (amount * basisPoints) / 10_000n;
}

/** Split `total` by integer weights so the parts add up exactly (largest remainder method). */
export function allocate(total: bigint, weights: bigint[]): bigint[] {
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (total < 0n || sum <= 0n || weights.some((w) => w < 0n)) throw new LedgerError("Invalid allocation weights");
  const parts = weights.map((w) => (total * w) / sum);
  let left = total - parts.reduce((a, b) => a + b, 0n);
  const order = weights
    .map((w, i) => ({ i, rest: (total * w) % sum }))
    .sort((a, b) => (b.rest > a.rest ? 1 : b.rest < a.rest ? -1 : a.i - b.i));
  for (const { i } of order) {
    if (left === 0n) break;
    parts[i]! += 1n;
    left -= 1n;
  }
  return parts;
}
