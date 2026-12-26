from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .store import Store  # @goto store=Store


class User:  # @def user=User
    def __init__(self, store: Store) -> None:  # @goto store=Store
        self.store = store  # @def store-attribute=store

    def saved(self) -> bool:
        return self.store.has(self)  # @goto store-attribute=store @goto has

    def twin(self) -> User:  # @goto user=User
        return User(self.store)  # @goto user=User
