# syntax=docker/dockerfile:1
# TutorialX cloud worker/control image. Pin the base by digest for releases:
#   docker build --build-arg NODE_IMAGE=node:22-slim@sha256:<digest> -f deploy/Dockerfile .
ARG NODE_IMAGE=node:22-slim
FROM ${NODE_IMAGE} AS build
WORKDIR /src
RUN corepack enable
COPY . .
# Optional corporate/proxy CA for the build only:  --secret id=extra_ca,src=/path/ca.pem
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm install --frozen-lockfile && pnpm build \
 && pnpm --filter @tutorialx/cloud deploy --prod --legacy /out

FROM ${NODE_IMAGE} AS runtime
ARG VERSION=0.1.0
LABEL org.opencontainers.image.title="tutorialx-cloud" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="Apache-2.0" \
      io.tutorialx.capabilities="control,worker" \
      io.tutorialx.renderer="none"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out /app
RUN useradd --system --uid 10001 --no-create-home tutorialx \
 && mkdir -p /var/lib/tutorialx/work && chown 10001:10001 /var/lib/tutorialx/work
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["node", "dist/bin.js"]
CMD ["serve"]
