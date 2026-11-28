FROM maven:3.9-eclipse-temurin-21-alpine AS build
WORKDIR /app
COPY pom.xml ./
COPY src ./src
RUN mvn -B -q -T 1 package

FROM eclipse-temurin:21-jre-alpine
WORKDIR /app
COPY --from=build /app/target/client.jar ./
RUN adduser -D -H tile
USER tile
CMD ["java", "-Xmx64m", "-jar", "client.jar"]
