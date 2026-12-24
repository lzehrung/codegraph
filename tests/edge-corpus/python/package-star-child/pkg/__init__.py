from .alpha import *

exposed()  # @goto alphaExport @ref alphaExport

try:
    first = helper.x()  # @goto not_found=x
except NameError:
    pass

from .helper import *

second = helper.x()  # @goto packageHelper
