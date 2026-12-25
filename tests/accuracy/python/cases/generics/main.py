from stacks import Box, Stack, first, swap


class Card:
    def name(self) -> str:  # @def card-name=name
        return "card"


stack = Stack[Card]()
stack.push(Card())
print(stack.last().name(), Box(Card()).get().name())  # @goto card-name=name @goto last @goto get
print(first([4, 5]), swap((1, 2)))
