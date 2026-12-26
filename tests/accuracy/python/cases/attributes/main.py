from fleet import Bike, Engine, Vehicle


def owner_of(vehicle: Vehicle):
    return vehicle.owner  # @goto class-owner=owner @goto sold-owner=owner


class Slot:
    def __init__(self):
        self.part = Engine(1)  # @def part

    def swap(self):
        self.part = Bike(Engine(2))  # @def other-part=part

    def start(self):
        return self.part.start()  # @goto part @goto other-part=part @goto not_found=start


bike = Bike(Engine(5))
bike.sell("Ann")
print(bike.start(), bike.engine.start(), bike.bell())  # @ref vehicle-start @ref engine-start
print(owner_of(bike), Vehicle.wheels, bike.wheels)  # @ref wheels @ref bike-wheels
slot = Slot()
print(slot.start())
slot.swap()
print(slot.start())
