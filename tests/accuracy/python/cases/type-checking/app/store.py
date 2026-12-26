from app.models import User  # @goto user=User @goto app/models.py=models


class Store:  # @def store=Store
    def __init__(self) -> None:
        self.users: list["User"] = []  # @def users @ref user

    def add(self, user: "User") -> "Store":  # @def add @ref user @ref store
        self.users.append(user)
        return self

    def has(self, user: User) -> bool:  # @def has @goto user=User
        return user in self.users  # @goto users
