# Toolchains for running each external case's upstream tests (verify-mutants.cjs).
# Build and run it with verify/run.sh; CI uses the same image.
FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd

ARG NODE_VERSION=24.12.0
ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git unzip xz-utils pkg-config \
      build-essential cmake autoconf automake libtool bison flex \
      python3 python3-venv python3-pip \
      golang-go \
      ruby ruby-dev bundler libyaml-dev \
      php-cli php-mbstring php-xml php-curl php-zip composer \
      openjdk-21-jdk maven \
      libicu74 libssl3t64 \
    && rm -rf /var/lib/apt/lists/*

# Node, for the TypeScript cases and the verifier itself.
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
    | tar -xJ -C /usr/local --strip-components=1

# Rust, shared and read-only; cargo's own state goes under $HOME.
ENV RUSTUP_HOME=/opt/rustup
RUN curl -fsSL https://sh.rustup.rs | CARGO_HOME=/opt/cargo sh -s -- -y --profile minimal --no-modify-path \
    && chmod -R a+rX /opt/rustup /opt/cargo
ENV PATH=/opt/cargo/bin:$PATH

# .NET: Serilog pins SDK 11 (preview) and FluentValidation pins 10; both allow roll-forward.
ENV DOTNET_ROOT=/opt/dotnet DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
RUN curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh \
    && bash /tmp/dotnet-install.sh --install-dir /opt/dotnet --channel 10.0 \
    && bash /tmp/dotnet-install.sh --install-dir /opt/dotnet --channel 11.0 --quality preview \
    ; rm -f /tmp/dotnet-install.sh; chmod -R a+rX /opt/dotnet
ENV PATH=/opt/dotnet:$PATH

# Newer Maven (commons-lang and gson enforce it), the .NET 8 and 9 runtimes for
# the test hosts, and oniguruma for jq's regex support.
ARG MAVEN_VERSION=3.9.11
RUN apt-get update && apt-get install -y --no-install-recommends libonig-dev libssl-dev && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL "https://archive.apache.org/dist/maven/maven-3/${MAVEN_VERSION}/binaries/apache-maven-${MAVEN_VERSION}-bin.tar.gz" | tar -xz -C /opt \
    && ln -sf /opt/apache-maven-${MAVEN_VERSION}/bin/mvn /usr/local/bin/mvn \
    && curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --install-dir /opt/dotnet --channel 8.0 --runtime dotnet \
    && curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --install-dir /opt/dotnet --channel 9.0 --runtime dotnet \
    && chmod -R a+rX /opt/dotnet
# Ignore repos' rust-toolchain files, which would download toolchains at run time.
ENV RUSTUP_TOOLCHAIN=stable
# UTF-8 file names (okio's test resources), and no stale .pyc after an edit within one second.
ENV LC_ALL=C.UTF-8 PYTHONDONTWRITEBYTECODE=1

# A user-owned HOME (mounted as a volume) keeps dependency caches between runs.
ENV HOME=/home/verify GOFLAGS=-mod=mod GOTOOLCHAIN=auto CARGO_HOME=/home/verify/.cargo
RUN git config --system safe.directory '*' && mkdir -p /home/verify /work && chmod 777 /home/verify /work
WORKDIR /work
