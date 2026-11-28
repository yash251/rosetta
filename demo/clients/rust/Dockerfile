FROM rust:1.100-slim-bookworm AS build
WORKDIR /app
# The demo builds every tile at once, so keep this one's compiler from taking all the memory.
ENV CARGO_BUILD_JOBS=2
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /app/target/release/client /client
USER nonroot
CMD ["/client"]
