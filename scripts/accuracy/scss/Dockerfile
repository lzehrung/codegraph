FROM dart@sha256:f5d6a19407db353f7e7413e1913dd57952ed3799085de01f433c8b1a8a6a3dc7 AS deps
ADD --checksum=sha256:7c728c610c5bfc9d8216526a5d8a595cda6faa4be47855fd506b69e9ca40e015 https://codeload.github.com/sass/dart-sass/tar.gz/880b00e1632aa90b633a87403244270f3bcbceba /tmp/sass.tgz
WORKDIR /opt/sass
RUN tar -xzf /tmp/sass.tgz --strip-components=1 && sed -i '/^dev_dependencies:/,$d' pubspec.yaml && dart pub get \
    && echo 'ecc6b6b6031c1e568f8d9f090c8e556e88bbce0a125640152b71224915569ec0  pubspec.lock' | sha256sum -c

FROM node@sha256:b8d2197aff9129d16c801a3e3e1b2a873c4946480f5a310f38056df2268c38d9 AS modules
WORKDIR /opt/modules
RUN npm install --ignore-scripts --no-audit --no-fund postcss@8.5.16 postcss-modules@9.1.4 typescript@6.0.3 \
    && echo 'f26b7a73ed047934877522b7f60f37a3afbe9d0f64b5bac51f8c0fec24dba134  package-lock.json' | sha256sum -c

FROM deps AS compiler
COPY hook.dart instrument.mjs census.dart /opt/sass/
COPY --from=modules /usr/local/bin/node /usr/local/bin/node
RUN --network=none sed -i 's/\r$//' hook.dart instrument.mjs census.dart \
    && sha256sum hook.dart instrument.mjs census.dart > /opt/scss-sources \
    && node instrument.mjs && dart compile exe census.dart -o /opt/scss-judge

FROM modules
COPY --from=compiler /opt/scss-judge /opt/scss-sources /opt/
