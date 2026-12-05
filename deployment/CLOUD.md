# Облачный стенд

Профиль рассчитан на отдельную Ubuntu 24.04 VM с 2 vCPU, 4 ГБ RAM, 30 ГБ диска и закреплённым публичным IPv4. Для сборки нужны JDK 21, git, curl, Docker с Compose V2 и Certbot 5.4+. В правилах сети разрешите TCP 80 и 443. SSH с ключом доступен с адреса администратора.

В одном HTTPS-адресе доступны кабинет, клиентский API `/api/` и вход Keycloak. Ожидаемый издатель токенов — `https://IP/realms/bank`. Данные и учётки генерируются заново на ВМ. Администрирование приложения на внешнем стенде отключено. Keycloak Admin, его master realm, базы и доставка событий используют внутреннюю сеть.

## Выпуск сертификата

Задайте выделенный ВМ публичный IPv4 в переменной `BANK_IP`. Первый выпуск выполняется через временный nginx, который обслуживает только проверку владения адресом. Команды выполняются на ВМ. Порт 80 до запуска свободен.

```bash
sudo install -d -m 0755 /var/www/bankdiploma-acme
docker run -d --rm --name bankdiploma-acme -p 80:80 \
  -v /var/www/bankdiploma-acme:/usr/share/nginx/html:ro nginx:1.30.5-alpine
sudo certbot certonly --webroot -w /var/www/bankdiploma-acme \
  --preferred-profile shortlived --ip-address "$BANK_IP" --cert-name bankdiploma-demo
docker stop bankdiploma-acme
```

## Запуск

Перед запуском подготовьте [расширение Keycloak для демонстрационной выдачи кода](keycloak/demo-code/README.md). Из корня клона выполните:

```bash
./deployment/cloud-up.sh "$BANK_IP"
sudo install -m 0755 deployment/cloud-reload-tls.sh \
  /etc/letsencrypt/renewal-hooks/deploy/bankdiploma-demo
sudo certbot renew --dry-run --run-deploy-hooks
```

После запуска nginx обслуживает ACME-проверку на порту 80 и перенаправляет остальные HTTP-запросы на HTTPS. Сертификат для IP действует около шести дней. Проверьте работу системного таймера Certbot. После каждого успешного обновления скрипт перечитывает сертификат в nginx. [Документация Let's Encrypt](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)

## Контроль с внешней сети

Откройте `https://IP/` без предупреждения о сертификате. В режиме инкогнито войдите с отдельной тестовой учёткой `demo-check`, привяжите аутентификатор, получите список двух учебных счетов, выполните перевод между ними и проверьте историю. Без токена `/api/accounts` и `/api/notifications` отвечают 401. Для `/admin/`, `/realms/master/` и `/internal/events` ожидается 404.

Реквизиты обеих синтетических учёток хранятся в `deployment/.local/users.json` на ВМ. Перед передачей `demo-reviewer` один раз настройте TOTP для этой учётной записи при подготовке стенда. Затем после проверки пароля Keycloak показывает в браузере окно с учебным кодом. Это имитация доставки кода для демонстрации. Учётка `demo-check` использует штатный вход с TOTP.
