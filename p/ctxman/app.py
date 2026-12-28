class Conn:
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return None

    def post(self):
        return 3
