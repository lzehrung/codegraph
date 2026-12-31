FROM golang@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS build
ENV CGO_ENABLED=0
RUN git init -q /terraform && cd /terraform \
    && git fetch -q --depth 1 https://github.com/hashicorp/terraform.git ae1d170d0a48b0b5f70666c43d6d190c9ca49b55 \
    && git checkout -q FETCH_HEAD && grep -qx 1.17.3 version/VERSION \
    && go build ./internal/terraform ./internal/providers/testing
COPY *.go /terraform/internal/codegraph-judge/
RUN cd /terraform && go build -trimpath -o /judge ./internal/codegraph-judge

FROM node@sha256:b8d2197aff9129d16c801a3e3e1b2a873c4946480f5a310f38056df2268c38d9
COPY --from=build /judge /usr/local/bin/terraform-judge
