from app import Repo


class Service:
    def __init__(self, repo: Repo) -> None:
        self._repo = repo

    def run(self) -> int:
        return self._repo.store(row='abc')


print(Service(Repo()).run())
