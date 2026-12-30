import missing.payment.Gateway;

class Fees {
    int base() { return 7; }
    int calculate(Gateway gateway) { return gateway.quote() + base(); }
    int calculate(Fees peer) { return peer.base(); }
    int call(Gateway value) { return calculate(value) + base(); }
}
