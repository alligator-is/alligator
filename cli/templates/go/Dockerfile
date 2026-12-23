FROM golang:1.27 AS build
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 go build -o /service .

FROM alpine:3
COPY --from=build /service /usr/local/bin/service
USER 1000
EXPOSE 4100
# /node: the folder with node.json, access.datalog and the key (a volume)
CMD ["service", "/node/node.json"]
