FROM node:26.14.0-alpine3.23 AS base
WORKDIR /app

FROM base AS dependencies
COPY package.json package-lock.json ./
RUN npm ci

FROM dependencies AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM dependencies AS test
COPY tsconfig.json ./
COPY Dockerfile ./Dockerfile
COPY src ./src
COPY tests ./tests
COPY public ./public
RUN npm test && touch /app/.tests-passed

FROM base AS runtime
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=test /app/.tests-passed ./tests-passed
COPY eval ./eval
COPY public ./public
RUN mkdir -p /app/data && chown -R node:node /app/data
EXPOSE 3000
USER node
CMD ["node", "dist/server.js"]
