__all__ = ["Transport"]


class Transport:
    def close(self):
        return 1


class FlowControl(Transport):
    def close(self):
        return 2
