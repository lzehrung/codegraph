def draw(wide):
    if wide:

        # The list for `line` is called complete, but it lacks the call below the block.
        def line():
            return "="

    else:

        def line():
            return "-"

    return line()
