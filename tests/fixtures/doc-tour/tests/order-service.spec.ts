import { describe, expect, it } from "vitest";
import { OrderService } from "../src/order-service.js";
import { InMemoryOrderRepository } from "../src/repository.js";

describe("OrderService", () => {
  it("adds tax to the order total", () => {
    const service = new OrderService(new InMemoryOrderRepository());
    const order = service.createOrder("ada", [{ sku: "pen", quantity: 2, unitPrice: 5 }]);
    expect(service.orderTotal(order.id)).toBe(12);
  });
});
