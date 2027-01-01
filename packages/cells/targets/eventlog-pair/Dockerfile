# The target of the failover cells of the event log: three hosts of @procedures/eventlog 0.77.0 on
# Node 24.21.0, and the program that stops one of them. The digest of the image and an npm lockfile
# pin them. The lockfile is npm-lock.json here, because npm leaves each package-lock.json out of a
# published tarball. The harness builds this folder as the context (packages/cells/src/eventlog-pair.ts).
FROM node:24.21.0-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1
WORKDIR /srv
COPY package.json ./
COPY npm-lock.json ./package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY pair.ts host.ts ./
