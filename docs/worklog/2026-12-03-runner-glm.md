# 2026-12-03 — модуль GLM (CEA-4)

Сделан `runner/adapters/glm.mjs` по разделу 13 и приложению Б `docs/spec.md`. Скрипт CLI ищется по
порядку: `ZCODE_CLI_PATH` (нет файла — ошибка, без запасного пути), обёртка `zcode.cmd` или `zcode` в PATH
(из неё берётся путь к `zcode.cjs`, переменные и каталог обёртки раскрываются), затем
`%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs`. Промпт — значением `-p`; длиннее
`max_inline_prompt_chars` — короткий `-p` с первой строкой и `--attach <r_dir>/prompt.md`. Новая сессия (раунд 1,
`--new-session`) получает модель через копию personal-конфига `<r_dir>/zcode-provider-config.json` (0o600,
runner удаляет её в finally) и переменные `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`/`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`;
доработка — `--resume`, без выбора модели. Файлы входа CLI задаются через `envRules().set`, только дочернему
процессу. Номер сессии — `sessionId` первого события; события других сессий (подагенты) пропускаются. Фактическая
модель — первые `providerId`/`modelId` в `payload` любого события. `resultType` — из `turn.completed` (в `result`
его нет, сверено по коду CLI 0.18.3), отчёт и расход — из `result`. Надзор: `permission_denied` и
`write_outside_worktree` (инструменты `Write`, `Edit`). `tools/zcli` оставлен ручным инструментом (решение 17).

Почему так: тесты идут через подменный `runner/test/fake-zcode.mjs` — как настоящий CLI, он берёт модель новой
сессии из копии конфига, помнит модель сессии для `--resume` и записывает аргументы, окружение и вложения. Формы
событий взяты из схем в коде `zcode.cjs` 0.18.3: конверт `{eventId, sessionId, seq, timestamp, type, payload}`,
`result` без конверта. Модуль не знает worktree в `parseLine` (у неё только строка и `state`), поэтому запоминает
его в `prepareLaunch`: worker ведёт один раунд и вызывает `prepareLaunch` до первой строки. `worker.mjs` не
тронут — его правит параллельная CEA-11.

При поломке первым проверять: `node runner/agent-task.mjs doctor --agent glm` (CLI, файлы входа, конфиги), затем
`events.jsonl` раунда — где на самом деле `providerId`/`modelId` и `resultType`.

Не тронуто: живой запуск модели (CEA-7). После него сверить тип события с моделью и не приходит ли раньше запрос
другой модели (заголовок сессии — тогда ложный `model_mismatch`), поля `tool.updated` и `permission.resolved`,
что раунд не кончается раньше подагентов при `--agent-always-background off`.

## Правки после проверки (R1, R2, R4, R7 из CEA-11)

- R1: `--attach` выбирается не только по `max_inline_prompt_chars`, но и по длине командной строки после экранирования,
  как её собирает libuv для Windows (`windowsCommandLineLength` в `runner/adapters/common.mjs`, предел 32 766).
  Формула сверена с настоящим запуском: ровно предел стартует, на знак больше — `ENAMETOOLONG`. Правило Windows
  действует на всех системах, чтобы выбор не зависел от машины.
- R2: worker пишет пути `cleanup` из `prepareLaunch` в `r<N>/cleanup.json` до запуска CLI; сверка пропавшего раунда
  и старт следующего раунда задачи удаляют файлы по списку. Список, который не удалось убрать целиком, остаётся до
  следующей попытки. При поломке смотреть первым: `cleanup.swept` и `cleanup.failed` в `runner.log` раунда.
- R4: `envValue`, `isFile`, `probeCli` — в `runner/adapters/common.mjs`, codex и glm берут оттуда.
- R7: описание `failLostPrepare` в `store.mjs` стоит над своим методом.
- Не тронуто: R3 (смена модели посреди раунда) и R5 — в CEA-7.
