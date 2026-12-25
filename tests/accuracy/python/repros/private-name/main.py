class Account:
    # Neither the list nor the rename of `__limit` has the spelling that other classes use.
    __limit = 10


class Savings(Account):
    def limit(self):
        return self._Account__limit
