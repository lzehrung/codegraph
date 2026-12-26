__all__ = ["price"]

PRICES = {"tea": 3, "milk": 2}  # @def prices=PRICES


def price(name):  # @def price
    return PRICES.get(name, 1)  # @goto prices=PRICES


def rebate(name):  # @def hidden-rebate=rebate
    return 0
