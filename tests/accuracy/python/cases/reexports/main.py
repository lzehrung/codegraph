import shop
from shop import *  # @goto shop/__init__.py=shop


def rebate(amount):  # @def own-rebate=rebate
    return amount - 1


cart = Cart().add("tea").add("milk")  # @goto cart=Cart
print(cart_total(cart), price("tea"))  # @goto total=cart_total @ref alias @goto price
print(shop.cart_total(cart), shop.price("milk"))  # @goto total=cart_total @ref alias @goto price
print(rebate(5))  # @goto own-rebate=rebate @not-ref hidden-rebate
