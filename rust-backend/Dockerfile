FROM rust:1-bookworm AS builder

WORKDIR /build
ENV CARGO_BUILD_JOBS=2
COPY rust-backend/Cargo.toml rust-backend/Cargo.lock ./
RUN mkdir -p src && echo "fn main() {}" > src/main.rs && cargo build --release && rm -rf src

COPY rust-backend/src ./src
RUN touch src/main.rs && cargo build --release

FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder /build/target/release/relay-arcade-server /app/relay-arcade-server
COPY backend/static /app/static

ENV STATIC_DIR=/app/static
EXPOSE 10000
CMD ["/app/relay-arcade-server"]
