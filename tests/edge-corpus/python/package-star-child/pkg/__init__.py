from .alpha import *

exposed()  # @goto alphaExport @ref alphaExport

try:
    first = helper.x()  # @goto not_found=x @known-gap wrong_python_star_excluded_module_binding observed=topHelper
except NameError:
    pass

from .helper import *

second = helper.x()  # @goto packageHelper @known-gap wrong_python_star_child_module_binding observed=topHelper
