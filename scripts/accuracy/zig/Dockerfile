FROM node@sha256:5647be709086c696ff32edaaf1c70cd26d1da6ab2b39c32f3c7b4c4a31957e37 AS tools
ADD --checksum=sha256:3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a https://ziglang.org/download/0.17.1/zig-x86_64-linux-0.17.1.tar.xz /tmp/zig.tar.xz
ADD --checksum=sha256:506b54165a54501be10748e0518368e84e90e971eba740c765dac4810765d0ed https://pkg.machengine.org/zig/zig-x86_64-linux-0.18.0-dev.1151+8dfb7a7cc.tar.xz /tmp/zig-dev.tar.xz
ADD --checksum=sha256:ea33f60cf1dc01bffd8c3894ebbef1979268b4e3377851fa1beb5366d369c183 https://github.com/zigtools/zls/releases/download/0.17.1/zls-x86_64-linux.tar.xz /tmp/zls.tar.xz
ADD --checksum=sha256:24aeeec8af16c381934a6cd7d95c807a8cb2cf7df9fa40d359aa884195c4716c https://ziglang.org/download/0.14.1/zig-x86_64-linux-0.14.1.tar.xz /tmp/zig-legacy.tar.xz
ADD --checksum=sha256:661f8d402ba3dc9b04b6e9bc3026495be7b838d2f18d148db2bd98bd699c1360 https://github.com/zigtools/zls/releases/download/0.14.0/zls-x86_64-linux.tar.xz /tmp/zls-legacy.tar.xz
ADD --checksum=sha256:39df9356b3bace81ccf53b398cae8a5c6d0d0b5f601c587c057add05d0566e2a https://builds.zigtools.org/zls-x86_64-linux-0.18.0-dev.69+e0911cd1.tar.xz /tmp/zls-dev.tar.xz
RUN mkdir -p /opt/zig /opt/zig-dev /opt/zls /opt/zig-legacy /opt/zls-legacy /opt/zls-dev \
    && tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1 \
    && tar -xJf /tmp/zig-dev.tar.xz -C /opt/zig-dev --strip-components=1 \
    && tar -xJf /tmp/zls.tar.xz -C /opt/zls \
    && tar -xJf /tmp/zig-legacy.tar.xz -C /opt/zig-legacy --strip-components=1 \
    && tar -xJf /tmp/zls-legacy.tar.xz -C /opt/zls-legacy \
    && tar -xJf /tmp/zls-dev.tar.xz -C /opt/zls-dev
COPY census.zig /tmp/census.zig
RUN sed -i 's/\r$//' /tmp/census.zig \
    && sha256sum /tmp/census.zig | cut -d' ' -f1 > /opt/census.digest \
    && for tool in zig zig-dev zig-legacy; do \
         ZIG_GLOBAL_CACHE_DIR=/tmp/zig-cache "/opt/$tool/zig" build-exe /tmp/census.zig \
           -lc -O ReleaseFast "-femit-bin=/opt/$tool-census" || exit 1; \
       done
FROM node@sha256:b8d2197aff9129d16c801a3e3e1b2a873c4946480f5a310f38056df2268c38d9
COPY --from=tools /opt /opt
