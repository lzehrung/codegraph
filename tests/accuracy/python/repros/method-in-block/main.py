import sys


class Process:
    def kill(self):
        return 9


class ChildProcess(Process):
    if sys.platform == "win32":

        def kill(self):
            return 1

    else:

        def kill(self):
            return 15

    def close(self):
        # This runs a method of this class, but it opens the one of `Process`.
        return self.kill()
