# DEPRECATED: superseded by harness/compose.superagent.yaml (image built from harness/Dockerfile.superagent). Kept for reference and for existing deployments; do not extend.
# JDK 8 and Maven 3.6.3 come from the same image the project's CI uses, so a GitLab ticket's verification runs the
# toolchain its pipeline ran. They are copied rather than installed because bookworm no longer packages JDK 8.
FROM maven:3.6.3-jdk-8 AS jdk8

FROM docker.m.daocloud.io/library/node:24-bookworm-slim

ENV NODE_ENV=production \
    DSH_HOME=/root/.dsh \
    DSH_SUPERAGENT_PROFILE=superagent-gitlab-test

ARG GH_VERSION=2.102.0
ARG GLAB_VERSION=1.128.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl tmux python3 tar openssh-client \
 && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" -o /tmp/gh.tgz \
 && tar -xzf /tmp/gh.tgz -C /tmp \
 && install -m 0755 "/tmp/gh_${GH_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh \
 && curl -fsSL "https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_amd64.tar.gz" -o /tmp/glab.tgz \
 && tar -xzf /tmp/glab.tgz -C /tmp bin/glab \
 && install -m 0755 /tmp/bin/glab /usr/local/bin/glab \
 && rm -rf /tmp/glab.tgz /tmp/bin \
 && rm -rf /tmp/gh.tgz "/tmp/gh_${GH_VERSION}_linux_amd64" /var/lib/apt/lists/* \
 && npm install --global --no-audit --no-fund @deepseek-ai/dsh@0.2.1-rc.5 \
 && corepack enable

# Toolchains a project declares (see docs/superagent-enterprise/EXECUTOR.md): JDK 8 + Maven 3.6.3 for the Java projects,
# on PATH so the `jdk8-maven` profile's probes find them without falling back to a host default.
COPY --from=jdk8 /usr/local/openjdk-8 /opt/jdk8
COPY --from=jdk8 /usr/share/maven /opt/maven363
ENV JAVA8_HOME=/opt/jdk8 \
    PATH=/opt/jdk8/bin:/opt/maven363/bin:$PATH

WORKDIR /app
COPY package.json pnpm-lock.yaml tsconfig.json tsdown.config.ts cordis.patch.yml ./
COPY src ./src
COPY locale ./locale
COPY prompts ./prompts
COPY skills ./skills
COPY README.md SETUP.md ./
RUN pnpm install --frozen-lockfile && pnpm build

COPY docker/profile.patch.yml docker/entrypoint.sh docker/configure.mjs docker/seed-diff.mjs ./docker/
COPY seed ./seed
RUN chmod 0755 docker/entrypoint.sh

EXPOSE 3083
VOLUME ["/root/.dsh"]
ENTRYPOINT ["/app/docker/entrypoint.sh"]
