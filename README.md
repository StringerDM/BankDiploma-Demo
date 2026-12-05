# BankDiploma Demo

Учебный стенд онлайн-банкинга. Клиент может просматривать счета и историю, подтверждать переводы между учебными счетами и получать уведомления. Роль администратора позволяет управлять доступом к кабинету. Счета, пользователи и суммы на стенде синтетические.

| Каталог | Содержание |
| --- | --- |
| [web](web/) | Интерфейс React, TypeScript и Vite |
| [banking-core](services/banking-core/) | Банковское ядро на Kotlin и Spring Boot с PostgreSQL |
| [notifications](services/notifications/) | Сервис уведомлений с собственной PostgreSQL |
| [contracts](contracts/) | Контракты HTTP API в OpenAPI |
| [deployment](deployment/) | Compose, nginx, Keycloak и локальный запуск |

## Запуск

[Инструкция для Windows](deployment/) содержит требования, команды запуска и остановки, настройку второго фактора и проверку стенда.

[Инструкция для облачного стенда](deployment/CLOUD.md) описывает HTTPS и браузерное окно с кодом для демонстрационной учётной записи.

## Проверка исходников

Из корня репозитория с JDK 21 и Docker:

```powershell
./gradlew.bat :services:banking-core:check :services:notifications:check --console=plain
```

На Linux или macOS используются те же задачи с `./gradlew`. Для проверки веб-части с Node.js 24:

```powershell
cd web
npm ci
npm test
npm run build
```
