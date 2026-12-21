FROM node:24-alpine

WORKDIR /app

COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=320"
EXPOSE 3000

CMD ["node", "src/main.ts"]
