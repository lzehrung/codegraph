import sys
from os.path import dirname


def init():
    sys.path.insert(0, dirname(__file__))
    try:
        from runtime_helper import create
        return create()  # @goto not_found=create @not-ref runtimeFactory
    finally:
        sys.path.pop(0)
