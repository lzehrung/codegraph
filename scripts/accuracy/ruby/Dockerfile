FROM ruby@sha256:be3c89fc9dc7303d785963dee26b0ce14a871bd5e935b97574e7c28e0cdc69b8
COPY gems.txt install.rb /opt/judge/
RUN mkdir /tmp/gems && cd /tmp/gems \
    && cut -c67- /opt/judge/gems.txt | xargs -P 8 -I{} curl -fsSLO --retry 5 https://rubygems.org/downloads/{} \
    && sha256sum --quiet -c /opt/judge/gems.txt && ruby /opt/judge/install.rb && rm -r /tmp/gems
