import sys

if sys.byteorder == "little":
    # The list for `MARK` is called complete, but it lacks the other arm.
    MARK = b"<"
else:
    MARK = b">"
