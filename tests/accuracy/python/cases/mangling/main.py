class Account:
    __limit = 10  # @def limit=__limit

    def __init__(self):
        self.__balance = 0  # @def balance=__balance

    def deposit(self, amount):
        self.__balance += min(amount, self.__limit)  # @goto limit=__limit
        return self.__balance  # @ref balance


class Savings(Account):
    __limit = 99  # @def savings-limit=__limit

    def limit(self):
        return self.__limit  # @goto savings-limit=__limit @not-ref limit


savings = Savings()
print(savings.deposit(50), savings.limit(), savings._Account__limit)  # @goto limit=_Account__limit
