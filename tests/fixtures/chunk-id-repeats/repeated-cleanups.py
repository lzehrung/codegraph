class First:
    def cleanup(self):
        return None


class Second:
    def prepare(self):
        values = [1, 2, 3, 4, 5, 6, 7, 8]
        return sum(values) * len(values)

    def cleanup(self):
        return None


class Third:
    pass
