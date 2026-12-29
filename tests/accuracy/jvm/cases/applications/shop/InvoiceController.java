package shop;

final class InvoiceController {
    private final InvoiceService service;
    InvoiceController(InvoiceService service) { this.service = service; }
    int submit(String code) { return service.total(code); }
    static class Decoy { int total(String code) { return 0; } }
}
