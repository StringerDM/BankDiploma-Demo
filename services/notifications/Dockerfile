FROM eclipse-temurin:21.0.11_10-jdk-jammy
WORKDIR /app
COPY services/notifications/build/libs/notifications-0.1.0.jar app.jar
USER 10001:10001
EXPOSE 8082
ENTRYPOINT ["java", "-Xms64m", "-Xmx192m", "-jar", "/app/app.jar"]
