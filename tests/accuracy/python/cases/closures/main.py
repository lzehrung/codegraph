count = 0  # @def count
limit = 3  # @def module-limit=limit


def tick():
    global count  # @goto count @goto counted=count
    count += 1  # @def counted=count @ref count
    return count  # @ref count


def counter(start):  # @def start
    total = start  # @def total @goto start

    def add(by):  # @def by
        nonlocal total  # @ref total
        total += by  # @ref total @goto by
        return total

    return add


class Window:
    limit = 5  # @def class-limit=limit
    double = limit * 2  # @goto class-limit=limit
    sizes = [limit for _ in range(2)]  # @goto module-limit=limit

    def size(self):
        return limit  # @goto module-limit=limit @not-ref class-limit


def shadow(limit=limit):  # @def argument-limit=limit
    return [limit for limit in range(limit)], limit  # @ref argument-limit


def largest(values):
    if (best := max(values)) > limit:  # @def best @goto module-limit=limit
        return best  # @goto best
    try:
        return values[limit]
    except IndexError as error:  # @def error
        return type(error).__name__  # @goto error


late = [lambda: later]
later = "late"  # @def later
print(tick(), tick(), counter(1)(by=4), Window.double, Window.sizes, Window().size())
print(shadow(2), largest([1, 9]), largest([1]), late[0]())
