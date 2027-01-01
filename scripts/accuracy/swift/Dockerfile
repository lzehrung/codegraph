FROM node@sha256:b8d2197aff9129d16c801a3e3e1b2a873c4946480f5a310f38056df2268c38d9 AS node
FROM swift@sha256:a7ccecd008cf59629610e994ab04f889d551b8ccc5a377284119f504fd56bbec
COPY --from=node /usr/local/bin/node /usr/local/bin/node
ADD --checksum=sha256:d245f3fb06086ad0ea493b40d0a1058f17529344b5fd52ca4a7f4271240810c8 https://codeload.github.com/apple/swift-numerics/tar.gz/0c0290ff6b24942dadb83a929ffaaa1481df04a2 /opt/numerics.tar.gz
COPY census.swift index.cpp /tmp/
RUN --network=none mkdir -p /opt/numerics && tar -xf /opt/numerics.tar.gz -C /opt/numerics --strip-components=1 \
    --wildcards '*/Sources/RealModule/*.swift' '*/Sources/_NumericsShims/include/*' \
    && rm /opt/numerics.tar.gz \
    && sed -i 's/\r$//' /tmp/census.swift /tmp/index.cpp \
    && cd /tmp && sha256sum census.swift index.cpp > /opt/swift-sources \
    && swiftc -I /usr/lib/swift/host -L /usr/lib/swift/host -Xlinker -rpath -Xlinker /usr/lib/swift/host census.swift -o /opt/swift-census \
    && clang++ -std=c++20 index.cpp -lIndexStore -o /opt/swift-index
