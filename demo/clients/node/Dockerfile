FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY client.mjs ./
USER node
CMD ["node", "client.mjs"]
