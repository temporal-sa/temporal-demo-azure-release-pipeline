# syntax=docker/dockerfile:1
# The release pipeline's build server sets NODE_IMAGE to a copy of the base image in the demo's own
# registry (scripts/mirror-base-image.sh): public registries rate-limit anonymous pulls from shared
# cloud IPs. The default keeps local `docker build` working.
ARG NODE_IMAGE=public.ecr.aws/docker/library/node:22-alpine
# Built by the release pipeline's ephemeral build server, with the repository root as the build context.
# The service has no runtime dependencies; the build stage only needs the TypeScript compiler.
FROM ${NODE_IMAGE} AS build
WORKDIR /app
RUN npm install --no-save --no-audit --no-fund typescript@5.9.3 @types/node@22.20.7
COPY tsconfig.base.json ./
COPY service/tsconfig.json service/tsconfig.build.json service/
COPY service/src service/src
RUN npx tsc -p service/tsconfig.build.json

FROM ${NODE_IMAGE}
# The service needs only the node binary at runtime. Removing the bundled npm/npx/corepack drops
# their dependency tree (the source of most scanner findings), and apk upgrade picks up OS fixes.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
ARG COMMIT_SHA=unknown
ENV NODE_ENV=production COMMIT_SHA=${COMMIT_SHA} PORT=8080
WORKDIR /app
COPY --from=build /app/service/lib ./lib
USER node
EXPOSE 8080
CMD ["node", "lib/src/main.js"]
