FROM node:22-alpine

# The upstream image can lag Alpine's BusyBox security updates.
RUN apk add --no-cache --upgrade busybox busybox-binsh ssl_client

# Pin the package manager used to install the application.
RUN npm install --global npm@12.2.0

WORKDIR /app

COPY package*.json ./
COPY vendor ./vendor

RUN npm ci

# Patch npm's bundled dependencies after installation, outside the app lockfile.
# Replace tar entirely because its v8 distribution has a different layout.
RUN npm install --prefix /tmp/npm-security-patches --ignore-scripts --no-audit --no-fund \
      brace-expansion@5.0.11 http-cache-semantics@4.3.0 undici@6.29.1 tar@8.1.10 \
    && rm -rf /usr/local/lib/node_modules/npm/node_modules/tar \
    && cp -R /tmp/npm-security-patches/node_modules/. /usr/local/lib/node_modules/npm/node_modules/ \
    && rm -rf /tmp/npm-security-patches

COPY . .

# Exercise the same patched npm that runs start:deploy.
RUN npm run build

EXPOSE 5001

CMD ["npm", "run", "start:deploy"]
