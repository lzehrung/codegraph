import plugins.alpha  # @goto not_found=plugins @goto plugins/alpha.py=alpha
from plugins.extra import beta  # @goto plugins/extra/beta.py=beta

print(plugins.alpha.start(), beta.start())  # @ref alpha-start @ref beta-start
