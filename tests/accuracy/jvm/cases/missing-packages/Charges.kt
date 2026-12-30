import missing.payment.Gateway

class Charges {
    fun base(): Int = 7
    fun calculate(gateway: Gateway): Int = gateway.quote() + base()
    fun calculate(peer: Charges): Int = peer.base()
    fun call(value: Gateway): Int = calculate(value) + base()
}
