class Node:
    pass


# `Node` in the annotation opens the function. The list and the rename of the class lack it.
def add(child: "Node"):
    return child
