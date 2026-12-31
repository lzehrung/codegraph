FROM silkeh/clang@sha256:f1d693e7af5ee954370e1f3605830d8cabc05f9731226fc99aa5e26127797c11
ADD --checksum=sha256:01b9c2ce786c9d00626b5861deed29198111625273cc08c1b0eb92e506542b4f https://apt.llvm.org/bookworm/pool/main/l/llvm-toolchain-19/libclang-19-dev_19.1.7~++20250114103228+cd708029e0b2-1~exp1~20250114103334.78_amd64.deb /tmp/clang-dev.deb
ADD --checksum=sha256:373cf20cec152895702c2903208bc823c671b6f0953e1b52e72ee7259554b218 https://deb.debian.org/debian/pool/main/l/leptonlib/libleptonica-dev_1.82.0-3+b3_amd64.deb /tmp/leptonica-dev.deb
RUN dpkg-deb -x /tmp/clang-dev.deb /opt/clang-dev && dpkg-deb -x /tmp/leptonica-dev.deb /opt/leptonica
