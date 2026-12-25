FROM rust:1-alpine AS build
WORKDIR /src
COPY . .
# not static, so that mimalloc below can take the place of the allocator in Alpine's C library
RUN RUSTFLAGS="-C target-feature=-crt-static" cargo build --release --locked

FROM alpine:3
# with several threads, the allocator of Alpine makes Rust two to four times slower
RUN apk add --no-cache libgcc mimalloc && ln -s "$(ls /usr/lib/libmimalloc.so.* | head -n 1)" /usr/lib/libmimalloc.so
ENV LD_PRELOAD=/usr/lib/libmimalloc.so
COPY --from=build /src/target/release/my-service /usr/local/bin/service
USER 1000
EXPOSE 4100
# /node: the folder with node.json, access.datalog and the key (a volume)
CMD ["service", "/node/node.json"]
