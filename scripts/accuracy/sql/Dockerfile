FROM postgres@sha256:87c8b42f423b45d5247e6aa8fdb2e7762fec164c68a50fe3eb07e7bfcaf4dbcf AS hook
RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends gcc libc6-dev postgresql-server-dev-17=17.12-1.pgdg13+1
COPY tree_hook.c /tmp/
RUN gcc -O2 -shared -fPIC -I "$(pg_config --includedir-server)" -o /tree_hook.so /tmp/tree_hook.c

FROM postgres@sha256:87c8b42f423b45d5247e6aa8fdb2e7762fec164c68a50fe3eb07e7bfcaf4dbcf
ENV PATH=/usr/lib/postgresql/17/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN echo "pglast==7.25 --hash=sha256:424312a94cd3b5e1b079177aa47a9ea3d1b5f321c76dd75e10794df8b3729323" > /tmp/packages.txt \
    && apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends python3-pip python3-psycopg2=2.9.10-1.pgdg130+2 \
      postgresql-17-plpgsql-check=2.12.1-1.pgdg13+1 \
    && pip install --break-system-packages --no-deps --require-hashes -r /tmp/packages.txt \
    && useradd -u 1000 -m judge && mkdir /opt/judge && chown judge /opt/judge \
    && (postgres --version; python3 -c "import sqlite3; print('SQLite', sqlite3.sqlite_version)") > /opt/judge/version \
    && su judge -c "$(which initdb) -D /opt/judge/pgdata -U postgres -A trust -E UTF8 --locale=C --no-sync"
COPY --from=hook /tree_hook.so /usr/lib/postgresql/17/lib/
