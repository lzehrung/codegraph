from .. import VERSION, config  # @goto version=VERSION @goto tool/config.py=config
from ..config import load as read  # @goto load=load @goto tool/config.py=config
from . import shared  # @goto tool/commands/shared.py=shared


def main():
    return VERSION, config.load(), read(), shared.label()  # @goto load @goto label @goto version=VERSION
