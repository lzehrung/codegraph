class Engine:
    def __init__(self, power):
        self.power = power  # @def power

    def start(self):  # @def engine-start=start
        return f"engine {self.power}"  # @goto power


class Vehicle:
    wheels = 4  # @def wheels
    owner = None  # @def class-owner=owner

    def __init__(self, engine: Engine) -> None:
        self.engine = engine  # @def engine
        self.log: list[str] = []  # @def log

    def sell(self, owner: str) -> None:
        self.owner = owner  # @def sold-owner=owner

    def start(self) -> str:  # @def vehicle-start=start
        self.log.append("start")  # @goto log
        return self.engine.start()  # @goto engine @goto engine-start=start


class Bike(Vehicle):
    wheels = 2  # @def bike-wheels=wheels

    def bell(self) -> int:
        return self.wheels + len(self.log)  # @goto bike-wheels=wheels @goto log
