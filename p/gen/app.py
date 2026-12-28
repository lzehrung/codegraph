from contextlib import contextmanager


class Tx:
    def finish(self):
        return 4


@contextmanager
def begin():
    yield Tx()
