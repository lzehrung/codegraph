def label():
    return "a"


# `label` on the right is the function, but it opens the new variable.
label = label()


class TimeoutError(TimeoutError):
    """The base class is the builtin one."""
