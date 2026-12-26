from app.models import User
from app.store import Store

store = Store()  # @goto store=Store
user = User(store)  # @goto user=User
print(user.saved(), store.add(user).has(user))  # @goto add @goto has
