import { renderInvoice } from "./invoice.js";
import { OrderService } from "./order-service.js";
import type { OrderLine } from "./types.js";

export interface HttpResponse {
  status: number;
  body: string;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function validateLine(line: OrderLine): void {
  if (!line.sku) throw new HttpError(400, "A line needs a sku");
  if (line.quantity <= 0) throw new HttpError(400, `Bad quantity for ${line.sku}`);
  if (line.unitPrice < 0) throw new HttpError(400, `Bad price for ${line.sku}`);
}

export function handleCreateOrder(service: OrderService, customer: string, lines: OrderLine[]): HttpResponse {
  lines.forEach(validateLine);
  const order = service.createOrder(customer, lines);
  return { status: 201, body: renderInvoice(order) };
}
