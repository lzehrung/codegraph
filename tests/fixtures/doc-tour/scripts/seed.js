export function seed(service, customer, lines) {
  service.createOrder(customer, lines);
}
