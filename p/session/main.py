from outside import Session
from app import App

s = Session()
s.add(App())
print(s.get(App).start())
