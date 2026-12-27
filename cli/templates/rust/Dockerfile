FROM rust:1-alpine AS build
WORKDIR /src
COPY . .
# not static, so that mimalloc below can take the place of the allocator in Alpine's C library; this image is
# a few days behind a new Rust, which the library may already ask for
RUN RUSTFLAGS="-C target-feature=-crt-static" cargo build --release --locked --ignore-rust-version

FROM alpine:3
# with several threads, the allocator of Alpine makes Rust two to four times slower
RUN apk add --no-cache libgcc mimalloc && ln -s "$(ls /usr/lib/libmimalloc.so.* | head -n 1)" /usr/lib/libmimalloc.so
# without huge pages of memory: a small node takes 27 instead of 49 MiB, at the same speed
ENV LD_PRELOAD=/usr/lib/libmimalloc.so MIMALLOC_ALLOW_THP=0
COPY --from=build /src/target/release/my-service /usr/local/bin/service
USER 1000
# TCP and QUIC
EXPOSE 4100 4100/udp
# /node: the folder with node.json, access.datalog and the key (a volume)
CMD ["service", "/node/node.json"]
