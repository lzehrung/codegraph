from app import begin

with begin() as tx:
    print(tx.commit())
