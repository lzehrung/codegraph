import shop
from discounts import rebate  # @goto own-rebate=rebate
from shop import *  # @goto shop/__init__.py=shop
from shop.prices import *

cart = Cart().add("tea").add("milk")  # @goto cart=Cart
print(cart_total(cart), price("tea"))  # @goto total=cart_total @ref alias @goto price
print(shop.cart_total(cart), shop.price("milk"))  # @goto total=cart_total @ref alias @goto price
print(rebate(5))  # @goto own-rebate=rebate @not-ref hidden-rebate
