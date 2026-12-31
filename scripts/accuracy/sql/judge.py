import json

import pglast
import psycopg2

from world import judge_renames


def load(project):
    if project.get("engine") == "sqlite":
        from sqlite import Sqlite

        return Sqlite(project)
    from postgres import Postgres

    return Postgres(project)


request = json.load(open("request.json", encoding="utf-8"))
if request["action"] == "answers":
    result = [load(project).answers() for project in request["projects"]]
else:
    result = [judge_renames(project, load) for project in request["projects"]]
server = open("/opt/judge/version", encoding="utf-8").read().split("\n")
tools = {"postgres": server[0], "sqlite": server[1], "parser": pglast.__version__, "driver": psycopg2.__version__.split()[0]}
print(json.dumps({"tools": tools, "result": result}, separators=(",", ":"), ensure_ascii=False))
