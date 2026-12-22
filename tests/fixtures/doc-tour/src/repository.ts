import type { Order } from "./types.js";

export interface OrderRepository {
  save(order: Order): void;
  find(id: string): Order | undefined;
}

export class InMemoryOrderRepository implements OrderRepository {
  private readonly orders = new Map<string, Order>();

  save(order: Order): void {
    this.orders.set(order.id, order);
  }

  find(id: string): Order | undefined {
    return this.orders.get(id);
  }
}
