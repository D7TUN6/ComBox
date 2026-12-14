FROM node:22-bookworm AS base
WORKDIR /app/combox-app-vue
COPY combox-api /app/combox-api
RUN npm --prefix /app/combox-api install --ignore-scripts \
 && npm --prefix /app/combox-api run build
COPY combox-app-vue/package*.json ./
RUN npm install --ignore-scripts

FROM base AS dev
COPY combox-app-vue/src ./src
COPY combox-app-vue/public ./public
COPY combox-app-vue/index.html ./index.html
COPY combox-app-vue/tsconfig.json ./tsconfig.json
COPY combox-app-vue/tsconfig.app.json ./tsconfig.app.json
COPY combox-app-vue/webpack.config.cjs ./webpack.config.cjs
EXPOSE 4173
CMD ["npm", "run", "dev"]

FROM base AS build
COPY combox-app-vue/src ./src
COPY combox-app-vue/public ./public
COPY combox-app-vue/scripts ./scripts
COPY combox-app-vue/index.html ./index.html
COPY combox-app-vue/tsconfig.json ./tsconfig.json
COPY combox-app-vue/tsconfig.app.json ./tsconfig.app.json
COPY combox-app-vue/webpack.config.cjs ./webpack.config.cjs
RUN npm run build

FROM node:22-bookworm AS runtime
WORKDIR /app/combox-app-vue
ENV NODE_ENV=production
COPY --from=build /app/combox-app-vue/dist ./dist
COPY --from=build /app/combox-app-vue/scripts ./scripts
COPY --from=build /app/combox-app-vue/package.json ./package.json
COPY --from=build /app/combox-app-vue/package-lock.json ./package-lock.json
COPY --from=build /app/combox-app-vue/node_modules ./node_modules
EXPOSE 4173
CMD ["npm", "run", "preview"]

FROM mcr.microsoft.com/playwright:v1.66.0-noble AS e2e
WORKDIR /tests
COPY combox-app-vue/package*.json ./
ARG COMBOX_API_VERSION=latest
RUN rm -f package-lock.json \
 && node -e "const fs=require('fs');const v=process.env.COMBOX_API_VERSION||'latest';const p='./package.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));j.dependencies=j.dependencies||{};j.dependencies['combox-api']=v;fs.writeFileSync(p,JSON.stringify(j,null,2));" \
 && npm install --ignore-scripts
COPY combox-app-vue/src ./src
COPY combox-app-vue/public ./public
COPY combox-app-vue/index.html ./index.html
COPY combox-app-vue/tsconfig.json ./tsconfig.json
COPY combox-app-vue/tsconfig.app.json ./tsconfig.app.json
COPY combox-app-vue/webpack.config.cjs ./webpack.config.cjs
CMD ["npm", "run", "test:e2e"]
