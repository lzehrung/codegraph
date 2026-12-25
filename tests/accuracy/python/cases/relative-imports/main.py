import tool.commands.run
import tool.commands.shared as common  # @goto tool/commands/shared.py=shared
from tool import config

print(tool.commands.run.main(), common.label())  # @goto label @goto tool/__init__.py=tool
print(tool.VERSION, tool.config.load(), config.load())  # @goto version=VERSION @goto load
