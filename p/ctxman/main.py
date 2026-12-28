from app import Conn

with Conn() as c:
    print(c.send())
