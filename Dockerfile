FROM node:22-bookworm-slim AS frontend
WORKDIR /src/web
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM mcr.microsoft.com/dotnet/sdk:10.0 AS backend
WORKDIR /src/server
COPY server/Discort.csproj ./
RUN dotnet restore
COPY server/ ./
COPY --from=frontend /src/server/wwwroot ./wwwroot
RUN dotnet publish --no-restore -c Release -o /out

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=backend /out/ ./
RUN mkdir /app/data && chown "$APP_UID" /app/data
USER $APP_UID
ENV ASPNETCORE_HTTP_PORTS=8080 Discort__DataPath=/app/data
EXPOSE 8080
ENTRYPOINT ["dotnet", "Discort.dll"]
