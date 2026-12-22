import { priceWithTax, TAX_RATE } from "./pricing.js";
import type { Order } from "./types.js";

export function renderInvoice(order: Order): string {
  const rows = order.lines.map((line) => {
    const total = priceWithTax(line.unitPrice * line.quantity, TAX_RATE);
    return `${line.quantity} x ${line.sku} ${total.toFixed(2)}`;
  });
  return `Invoice for ${order.customer}: ${rows.join("; ")}`;
}
