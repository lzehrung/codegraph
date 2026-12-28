from app import rows

print([r.render() for r in rows()])
for r in rows():
    print(r.render())
