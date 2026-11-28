FROM mcr.microsoft.com/dotnet/sdk:10.0-alpine AS build
WORKDIR /src
COPY client.csproj packages.lock.json ./
RUN dotnet restore --locked-mode --disable-parallel
COPY Program.cs ./
RUN dotnet publish --no-restore -c Release -o /app -maxcpucount:1

FROM mcr.microsoft.com/dotnet/runtime:10.0-alpine
WORKDIR /app
COPY --from=build /app ./
USER $APP_UID
CMD ["dotnet", "client.dll"]
