from repo import Repo, date  # @ref Repo @ref dateClass


def run(r: Repo) -> Repo:  # @ref Repo
    r.save()  # @ref save @goto save
    return Repo()  # @ref Repo @goto Repo


def next(
    date:  # @def dateParam=date
        date,  # @goto dateClass @ref dateClass @not-ref dateParam
) -> date:  # @goto dateClass @ref dateClass @not-ref dateParam
    return date  # @goto dateParam @ref dateParam @not-ref dateClass


def forward(
    value: Later,  # @goto Later @ref Later
) -> list[Later]:  # @goto Later @ref Later
    return [value.render()]  # @goto lateRender @ref lateRender


class Later:  # @def Later @coverage Later complete
    def render(self):  # @def lateRender=render
        return 1
