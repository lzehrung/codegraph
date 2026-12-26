from .prices import price  # @goto price


class Cart:  # @def cart=Cart
    def __init__(self):
        self.items = []  # @def items

    def add(self, name):  # @def add
        self.items.append(name)  # @goto items @goto not_found=append
        return self


def total(cart):  # @def total
    return sum(price(name) for name in cart.items)  # @goto price


def rebate(cart):
    return total(cart) // 10
