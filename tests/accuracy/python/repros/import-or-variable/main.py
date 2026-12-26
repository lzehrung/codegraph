from testing import Client


def client(kind=None):
    found = kind
    if found is None:
        # The list for `Client` is called complete, but `found()` can run it too.
        from testing import Client as found
    return found()


client(Client)
