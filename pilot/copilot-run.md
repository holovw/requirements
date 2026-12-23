# Чистий пілот GitHub Copilot

Потрібні Node.js 24, npm і редактор із налаштованим Copilot у режимі агента, що може читати файли, записувати чернетки й виконувати команди. Усі дані вигадані. Доступ до Azure DevOps і репозиторіїв продукту не потрібен.

Розпакуй архів у новий каталог. Відкрий **лише папку `runner`** в окремому вікні редактора. Цю інструкцію тримай окремо від чату. Команди нижче виконуй з `runner`. Не додавай до робочої області старий проєкт, історію чатів чи зразки відповідей.

## 1. Підготовка та перевірка відновлення

```sh
node -v
npm ci --ignore-scripts --no-audit --no-fund
npm run --silent pipeline -- check-config pilot
npm run --silent pipeline -- import pilot
npm run --silent pipeline -- plan pilot --summary
npm run --silent pipeline -- next pilot --summary
```

Встановлення залежностей потребує доступу до npm або заповненого кешу. Після імпорту очікуй 8 унікальних тікетів і 6 задач оцінювання. Остання команда відкриє першу задачу. Запиши її taskId. Закрий термінал, відкрий новий у тій самій папці й виконай

```sh
npm run --silent pipeline -- resume pilot --summary
```

Переконайся, що taskId, inputVersion і output збігаються. Нічого не записуй у result.json вручну. До завершення етапу ADO залиш `after-ado` поза редактором.

## 2. Аналіз ADO

У новий чат Copilot встав цей запит.

> Використай .github/skills/orchestrator/SKILL.md для pilot. Почни з plan pilot --summary. Віднови активну задачу через resume. Виконуй лише assess-ado за інструкцією спеціаліста. Читай тільки пакет поточної задачі. Після кожної чернетки виконуй submit. Зупинись на першій межі пакета або done. Покажи status pilot --summary та причини помилок.

На межі пакета відкрий новий чат. Якщо наступна операція — assess-ado, продовж таким запитом.

> Продовжуй pilot за .github/skills/orchestrator/SKILL.md. Дозволяю перейти межу попереднього пакета командою batch pilot один раз, якщо plan показує batch. Виконай тільки assess-ado до наступної межі або done. Покажи стислий статус.

Перший done означає завершення оцінки ADO. Перевір, що завершено всі 6 задач. Якщо є питання, залиш їх відкритими.

## 3. Підключення незалежних спостережень

У терміналі з `runner` виконай один раз

```sh
node -e "const fs=require('node:fs'); fs.copyFileSync('../after-ado/observations.json','pilot/observations.json',fs.constants.COPYFILE_EXCL)"
npm run --silent pipeline -- discover pilot
npm run --silent pipeline -- plan pilot --summary
```

Команда копіювання зупиниться, якщо файл уже існує. При відновленні перевір поточний етап через status. Пілот використовує підготовлені спостереження. Аналіз справжнього коду через observe-page перевіряється окремо.

## 4. Прив’язка та консолідація

Для кожного пакета починай **новий чистий чат**. Спочатку перевір nextOperation у виводі plan. Вибери відповідний запит.

**map-requirements**

> За .github/skills/orchestrator/SKILL.md виконай для pilot один пакет map-requirements. Почни з plan pilot --summary. Якщо action дорівнює batch і nextOperation дорівнює map-requirements, виконай batch pilot один раз. Використовуй лише дозволені пакети та структурні кандидати. Зупинись на наступній межі або зміні операції. Покажи стислий статус.

**consolidate**

> За .github/skills/orchestrator/SKILL.md виконай для pilot один пакет consolidate. Почни з plan pilot --summary. Якщо action дорівнює batch і nextOperation дорівнює consolidate, виконай batch pilot один раз. Дотримуйся схеми й меж кожного пакета. Збережи невирішені питання без автоматичного погодження. Зупинись на наступній межі або done. Покажи стислий статус.

Якщо сесію перервано, починай з plan і resume. За retry спершу зафіксуй ID та помилку валідації. Для повторної спроби конкретної задачі використай `npm run --silent pipeline -- retry pilot TASK_ID`, замінивши TASK_ID на її ID. За restore-input перевір зазначений вхід. Перш ніж змінювати джерела або починати заново, збережи поточну папку.

## 5. Збірка й повторний запуск

Коли всі операції завершені, виконай у терміналі

```sh
npm run --silent pipeline -- status pilot --summary
npm run --silent pipeline -- build pilot
npm run --silent pipeline -- audit pilot
npm run --silent pipeline -- review pilot
```

Почни з `docs/pilot/README.md`. Звіт та індекси лежать у `docs/pilot/requirements-analysis/`. Після першого аудиту повтори без змін

```sh
npm run --silent pipeline -- import pilot
npm run --silent pipeline -- discover pilot
npm run --silent pipeline -- plan pilot --summary
npm run --silent pipeline -- build pilot
npm run --silent pipeline -- audit pilot
```

Очікуй done, відсутність нових задач, reused у збірці та valid в аудиті. Аудит перевіряє цілісність. Правильність інтерпретації вимог оціни окремо після завершення всіх чатів.

## 6. Що зберегти для перевірки

Збережи повну копію каталогу першого прогону локально. Для розбору достатньо надіслати `docs/pilot/`, стислий статус, вивід audit та review, назву моделі, кількість чатів, помилок submit і ручних виправлень. Запиши batch.bytes на кожній межі. Це оцінка розміру пакетів у байтах. Якщо редактор показує витрати токенів, запиши їх окремо. Не передавай налаштування редактора, секрети або node_modules.

Порівнюй результат із контрольними сценаріями окремо від агента. Зміни спостережень і тестове рішення перевіряй тільки на окремих копіях завершеного пілота. Для нового незалежного проходу розпакуй початковий архів у нову папку.
