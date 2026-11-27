export const MAX_MONEY = 9_000_000_000_000_000;
export function parseAmount(value: string): number {
  const match = /^(0|[1-9]\d{0,13})(?:[.,](\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new Error('Введите сумму в рублях, не более двух знаков после запятой.');
  const minor = BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
  if (minor <= 0n || minor > BigInt(MAX_MONEY)) throw new Error('Сумма должна быть положительной и не превышать допустимый предел.');
  return Number(minor);
}
export function money(minor: number): string {
  const integer = BigInt(minor);
  const absolute = integer < 0n ? -integer : integer;
  return `${integer < 0n ? '−' : ''}${(absolute / 100n).toLocaleString('ru-RU')},${String(absolute % 100n).padStart(2, '0')} ₽`;
}
