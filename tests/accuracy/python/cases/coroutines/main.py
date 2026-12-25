import asyncio


class Session:
    def __init__(self) -> None:
        self.calls = 0  # @def calls

    async def __aenter__(self) -> "Session":
        return self

    async def __aexit__(self, *error: object) -> None:
        self.calls = -1  # @def closed-calls=calls

    async def fetch(self, key: str) -> str:  # @def fetch @def key
        self.calls += 1  # @def counted-calls=calls
        return key.upper()  # @goto key


async def numbers(limit: int):  # @def numbers @def limit
    for value in range(limit):  # @def value @goto limit
        yield value  # @goto value


async def run() -> list[object]:  # @def run
    seen: list[object] = []  # @def seen
    async with Session() as session:  # @def session
        seen.append(await session.fetch(key="a"))  # @goto session @goto fetch @goto key @goto seen
        seen.append(session.calls)
        async for number in numbers(limit=2):  # @goto numbers @goto limit
            seen.append(number)
    seen += [item async for item in numbers(1)]
    return seen


print(asyncio.run(run()))  # @ref run
