FROM composer@sha256:87eb088fe4f5fdd68c9774105352631ec6f822400ef2569dbc47fd8c52441416 AS dependencies
WORKDIR /opt/tools
COPY toolchain.json composer.json
COPY toolchain.lock composer.lock
RUN composer install --no-interaction --no-plugins --no-scripts --prefer-dist --ignore-platform-reqs
ADD --checksum=sha256:dffeadd6fdc6ef0cf31f6d4aedff3fcbdf319314dee121e134a7922eb48bf1b2 https://codeload.github.com/symfony/demo/tar.gz/850536cf3439526b91bf5fba8aefa960ffd7cae8 /tmp/demo.tgz
ADD --checksum=sha256:7c7d5c24bdcb87109e4f7348a572b5d315b9a56d23ffbf3f8095d0e7395559ad https://codeload.github.com/roots/wp-password-bcrypt/tar.gz/e84fb85329c54b99a9176751cfb885497bcdc110 /tmp/password.tgz
RUN set -eu; for name in demo password; do \
    top=$(tar -tzf "/tmp/$name.tgz" | head -n1); mkdir "/opt/$name"; cd "/opt/$name"; \
    tar -xzf "/tmp/$name.tgz" --strip-components=1 "${top}composer.json" "${top}composer.lock"; \
    composer install --no-interaction --no-plugins --no-scripts --prefer-dist --ignore-platform-reqs; \
    php -r '$p=json_decode(file_get_contents("composer.json"),true); unset($p["autoload"],$p["autoload-dev"]); file_put_contents("composer.json",json_encode($p));'; \
    composer dump-autoload --no-interaction --no-plugins --no-scripts --ignore-platform-reqs; \
    done
FROM node@sha256:b8d2197aff9129d16c801a3e3e1b2a873c4946480f5a310f38056df2268c38d9 AS node
FROM php@sha256:404024f3b9952e3c418a634d2f0b37c188af32920fd6a2ecd5ea305c62a2b34a
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /opt/tools/vendor /opt/tools/vendor
COPY --from=dependencies /opt/demo/vendor /opt/demo/vendor
COPY --from=dependencies /opt/password/vendor /opt/password/vendor
