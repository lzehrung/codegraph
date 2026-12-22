export const TAX_RATE = 0.2;

export function priceWithTax(net: number, rate: number): number {
  return Math.round(net * (1 + rate) * 100) / 100;
}
