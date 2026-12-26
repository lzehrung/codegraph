next_value = 1


def f(old: int) -> int:
    return old + next_value


class Window:
    values = list(range(2))

    def size(self):
        return self.values
