import { HttpError } from "./handler.js";
import { priceWithTax, TAX_RATE } from "./pricing.js";
import type { OrderRepository } from "./repository.js";
import type { Order, OrderLine } from "./types.js";

function checkLine(line: OrderLine): void {
  if (!line.sku) throw new HttpError(400, "A line needs a sku");
  if (line.quantity <= 0) throw new HttpError(400, `Bad quantity for ${line.sku}`);
  if (line.unitPrice < 0) throw new HttpError(400, `Bad price for ${line.sku}`);
}

export class OrderService {
  constructor(private readonly repository: OrderRepository) {}

  createOrder(customer: string, lines: OrderLine[]): Order {
    lines.forEach(checkLine);
    const order: Order = { id: `order-${lines.length}-${customer}`, customer, lines };
    this.repository.save(order);
    return order;
  }

  orderTotal(id: string): number {
    const order = this.repository.find(id);
    if (!order) throw new HttpError(404, `No order ${id}`);
    const net = order.lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
    return priceWithTax(net, TAX_RATE);
  }
}
