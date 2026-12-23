FROM node:24-alpine
WORKDIR /app
COPY . .
RUN npm ci --omit=dev
USER node
EXPOSE 4100
# /node: the folder with node.json, access.datalog and the key (a volume)
CMD ["node", "main.ts", "/node/node.json"]
