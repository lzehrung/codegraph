from plugins.alpha import start as start_alpha  # @goto alpha-start=start


def start():  # @def beta-start=start
    return "beta after " + start_alpha()  # @ref alpha-start
