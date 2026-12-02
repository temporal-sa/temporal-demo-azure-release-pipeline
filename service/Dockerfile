# syntax=docker/dockerfile:1
# Built by the release pipeline's ephemeral build server, with the repository root as the build context.
# The service has no runtime dependencies; the build stage only needs the TypeScript compiler.
FROM node:22-alpine AS build
WORKDIR /app
RUN npm install --no-save --no-audit --no-fund typescript@5.9.3 @types/node@22.20.7
COPY tsconfig.base.json ./
COPY service/tsconfig.json service/tsconfig.build.json service/
COPY service/src service/src
RUN npx tsc -p service/tsconfig.build.json

FROM node:22-alpine
ARG COMMIT_SHA=unknown
ENV NODE_ENV=production COMMIT_SHA=${COMMIT_SHA} PORT=8080
WORKDIR /app
COPY --from=build /app/service/lib ./lib
USER node
EXPOSE 8080
CMD ["node", "lib/src/main.js"]
