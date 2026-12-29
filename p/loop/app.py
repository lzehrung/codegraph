class Row:
    def render(self) -> str:
        return 'r'


def rows() -> list[Row]:
    return [Row(), Row()]
