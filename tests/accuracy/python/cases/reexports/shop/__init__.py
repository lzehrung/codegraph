"""A package that offers names from its modules."""

from .cart import Cart, total as cart_total  # @goto cart=Cart @goto total @def alias=cart_total
from .prices import *

__all__ = ["Cart", "cart_total", "price"]
