class Base:
    def __init__(self, name):  # @def base-init=__init__ @def base-name-argument=name
        self.name = name  # @def name

    def greet(self):  # @def base-greet=greet
        return f"base {self.name}"  # @goto name

    def only_base(self):  # @def only-base=only_base
        return "only"


class Middle(Base):
    def __init__(self, name, size):  # @def middle-init=__init__
        super().__init__(name=name)  # @goto base-init=__init__ @ref base-name-argument
        self.size = size  # @def size

    def greet(self):  # @def middle-greet=greet
        return "middle " + super().greet()  # @goto base-greet=greet


class Loud:
    def shout(self):  # @def shout
        return self.greet().upper()  # @goto not_found=greet
