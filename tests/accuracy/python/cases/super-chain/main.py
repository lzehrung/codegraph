from bases import Loud, Middle


class Leaf(Middle, Loud):
    def __init__(self):
        super().__init__("leaf", size=3)  # @goto middle-init=__init__

    def greet(self):  # @def leaf-greet=greet
        return "leaf " + super().greet() + super().only_base()  # @goto middle-greet=greet @goto only-base=only_base


leaf = Leaf()
print(leaf.greet(), leaf.shout(), leaf.name, leaf.size)  # @goto leaf-greet=greet @goto shout @goto name @goto size
