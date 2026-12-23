FROM rust:1-alpine AS build
WORKDIR /src
COPY . .
RUN cargo build --release --locked

FROM alpine:3
COPY --from=build /src/target/release/my-service /usr/local/bin/service
USER 1000
EXPOSE 4100
# /node: the folder with node.json, access.datalog and the key (a volume)
CMD ["service", "/node/node.json"]
