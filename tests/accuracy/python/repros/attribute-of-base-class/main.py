class Reader:
    def __init__(self):
        # Neither the list nor the rename of this attribute has the two uses in `FileReader`.
        self.stream = None

    def is_open(self):
        return self.stream is not None


class FileReader(Reader):
    def open(self, path):
        self.stream = open(path)
        return self.stream.read()
