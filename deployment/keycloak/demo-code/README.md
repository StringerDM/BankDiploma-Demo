# Учебное окно с кодом входа

Keycloak проверяет пароль, затем открывает стандартную форму одноразового кода. Расширение добавляет к этой форме браузерное окно с текущим кодом для заранее настроенной синтетической учётной записи. Оно имитирует доставку уведомления внутри стенда. Проверку самого кода выполняет Keycloak. Секрет генератора остаётся на сервере.

В облачном профиле окно доступно только для `demo-reviewer` в клиенте `bank-web` области `bank`. Для остальных учётных записей действует штатный ввод кода.

## Сборка

Используйте JDK 21 и каталог lib/lib/main распакованного Keycloak 26.7.4. В примере KEYCLOAK_LIB указывает на этот каталог. Команды выполняются из корня репозитория.

```bash
src=deployment/keycloak/demo-code
classes=$(mktemp -d)
mkdir -p "$classes/META-INF/services" deployment/.local
javac --release 21 -encoding UTF-8 -cp "$KEYCLOAK_LIB/*" -d "$classes" "$src/DemoCodeFactory.java"
cp "$src/org.keycloak.authentication.AuthenticatorFactory" "$classes/META-INF/services/"
jar --create --file deployment/.local/bank-demo-code.jar -C "$classes" .
```

Облачный профиль подключает собранный JAR из `deployment/.local/bank-demo-code.jar` в режиме `reviewer`. Перед передачей учётной записи проверяющему настройте для неё TOTP по [инструкции облачного стенда](../../CLOUD.md).
