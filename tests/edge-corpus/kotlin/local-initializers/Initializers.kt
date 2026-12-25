package edge.initializers

fun compute(x: Int): Int = x // @def outerCompute=compute

fun selfCall(x: Int): Int {
    val compute = // @def localCompute=compute
        compute(x) // @goto outerCompute=compute @ref outerCompute @not-ref localCompute
    return compute // @goto localCompute=compute @ref localCompute @not-ref outerCompute
}

class Client {
    fun retrying(): Client = this // @def retrying
}

class Owner {
    val name: String? = null // @def propertyName=name
    val client: Client = Client() // @def propertyClient=client

    fun smartCast() {
        val name = // @def localName=name @coverage localName complete
            name ?: return // @goto propertyName=name @ref propertyName @not-ref localName
        println(name) // @goto localName=name @ref localName @not-ref propertyName
    }

    fun builder() {
        val client = // @def localClient=client
            client.retrying() // @goto propertyClient=client @ref propertyClient @goto retrying @not-ref localClient
        println(client) // @goto localClient=client @ref localClient
    }

    fun destructured(pair: Pair<Int, Int>) { // @def paramPair=pair
        val (pair, other) = // @def localPair=pair
            pair // @goto paramPair=pair @ref paramPair @not-ref localPair
        println(pair + other) // @goto localPair=pair @ref localPair
    }
}

fun caught(total: Int) {
    val result = try { total } catch (failure: Exception) { // @def failure
        failure.hashCode() // @goto failure @ref failure
    }
    println(result)
}
