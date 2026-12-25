from fleet import Bike, Engine, Vehicle


def owner_of(vehicle: Vehicle):
    return vehicle.owner  # @goto class-owner=owner @goto sold-owner=owner


bike = Bike(Engine(5))
bike.sell("Ann")
print(bike.start(), bike.engine.start(), bike.bell())  # @ref vehicle-start @ref engine-start
print(owner_of(bike), Vehicle.wheels, bike.wheels)  # @ref wheels @ref bike-wheels
