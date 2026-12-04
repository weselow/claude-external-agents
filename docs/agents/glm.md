# Делегирование задач локальному GLM из AI-оркестратора

Техническое задание на skill `glm-task` и приложенный runner. Оркестратор ставит задачу из UTF-8 файла, GLM выполняет её в отдельном локальном Git worktree, фоновый runner сохраняет отчёт и diff и будит оркестратора, тот проверяет результат и либо принимает работу, либо возвращает задачу на доработку в той же сессии. Документ описывает проект, а не готовый skill. Согласован с [codex.md](codex.md): те же `task_id`, идентификатор запроса, раунды и набор команд.

Общая часть (контракт команд, раунды, состояние, снимки, отчёт) сведена в [docs/spec.md](../../plugin/docs/spec.md), что различается у zcode — в его приложении Б. При расхождении действует `spec.md` (в том числе имя команды `agent-task` вместо `glm-task`, refs `refs/agent-task/…` и `--wait`); здесь — проверенные факты CLI и исходная постановка.

Проверено 2026-12-03 на zcode 0.18.3, Node 25.9.0, Git 2.56, Windows 11. Отдельного `glm` CLI нет: GLM-модели запускаются через `zcode` (`node <ZCode>\resources\glm\zcode.cjs`).

## Решения

- Постановка и замечания передаются файлами. `zcode -p` не читает stdin, поэтому runner читает файл сам и передаёт текст значением `--prompt`, а при превышении лимита прикладывает файл через `--attach`. Для оркестратора контракт прежний: на входе UTF-8 файл.
- Язык runner не фиксируется. ТЗ задаёт контракт команд, форматы файлов, алгоритм worker и требования к запуску процессов.
- Skill вызывает любой агент: `SKILL.md` и команда `glm-task` с JSON на входе и выходе. Пробуждение оркестратора настраивается: webhook или команда.
- Модель выбирает оркестратор по списку из `models.json`. Список ведёт пользователь; `models probe` проверяет доступность модели, `models refresh` перестраивает список по каталогу CLI.

Состав skill: `SKILL.md`, обёртка `glm-task` (язык реализации скрыт от оркестратора), `config.json`, `models.json`, `templates/first.md`, `templates/revise.md`, `templates/report.schema.json`.

## Проверенные факты CLI

| Что | Результат проверки |
|---|---|
| Промпт в headless | Только значение `--prompt`. stdin игнорируется: `-p ""` при поданном stdin даёт `--prompt requires non-empty text.` и код 1 |
| Лимит аргумента | 32 500 симв. проходят, 33 000 дают `ENAMETOOLONG` на spawn. Кириллица, кавычки, `\`, `$`, `%`, `^`, `&`, `|`, переводы строк и табы проходят символ в символ при передаче массивом аргументов без shell |
| `--attach <файл>` | Файл 51 КБ (32 тыс. симв.) дошёл целиком без чтения инструментами |
| `--cwd <путь>` | Рабочий каталог. `AGENTS.md` подхватывается сам: каталог или выше до корня проекта, первый найденный, до 100 КБ |
| `--resume sess_…` | Та же сессия, модель помнит предыдущий раунд. Вместе с `--continue` — ошибка. `-c` берёт последнюю сессию каталога, не использовать |
| `--output-format` | В `--help` не показан; допустимы `text`, `json`, `stream-json`. `stream-json` пишет NDJSON в stdout, последняя строка — `result` |
| События | `session.titleUpdated` (первое, содержит `sessionId`), `turn.started`, `model.streaming`, `tool.updated`, `permission.requested`, `permission.resolved`, `checkpoint.created`, `turn.completed`, `result` |
| `result` | `{type, sessionId, traceId, turnId, response, usage{inputTokens, outputTokens, cacheReadTokens, modelRequestCount}, eventCount, projection{contextUsed, contextWindow}}` |
| `resultType` в `turn.completed` | `success`, `cancelled`, `error_max_turns`, `error_max_budget`, `error_during_execution`, `error_max_tool_calls` |
| Коды выхода | 0 — раунд завершён, даже если работа не сделана. 1 — ошибка, в stderr `Error: … (traceId: …)`. 129, 130, 143 — SIGHUP, SIGINT, SIGTERM. stderr с информационными строками вроде `ZCode Built-in updated … source=CDN` ошибкой не считать |
| Разрешения | В `-p` интерактивного запроса нет. `AskUserQuestion` отклоняется (`decision: deny`), модель продолжает, раунд формально `success` |
| Модель | Флага `--model` нет. `/model list` в `-p` не команда: текст уходит модели |
| Модель новой сессии | `defaultModelSelection` personal-конфига, если выбор валиден, иначе первая модель первого видимого провайдера. Выбор без `options.reasoningLevel` невалиден |
| Standalone-конфиг | Тот же `~/.zcode/v2/provider_config.json`, что у приложения. Выбор без `options.reasoningLevel` не применяется: до входа CLI фактически работала `deepseek/deepseek-flash`. Вход CLI переписал `defaultModelSelection` общего конфига на главную модель тарифа, `GLM-5.4` |
| Вход и конфиг приложения | По коду `zcode.cjs` 0.18.3: при запуске `tui`, `login`, `logout` без `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` CLI подставляет `~/.zcode/v2/provider_config.json` (`prepareCliProviderRuntimeEnv`), а вход (`persistStandaloneCodingPlanConnection`) пишет туда `defaultModelSelection`. Ключ и запись входа уходят в хранилище из `ZCODE_CREDENTIALS_FILE`. Поэтому `zcli` запускает CLI всегда с временной копией конфига: вход CLI выбор модели приложения не меняет |
| Вход по ключу Coding Plan | Окна ZCode (TUI) в установке нет (см. строку TUI), подкоманды входа по ключу у CLI нет. `zcli login-key` спрашивает ключ без эха (или берёт первую строку stdin), загружает бандл `zcode.cjs` с заменой вызова CLI на выдачу его API (`plugin/tools/zcli/zcode-api.mjs`, проверено на 0.18.3) и вызывает `configureCodingPlanApiKey` — то же, что команда TUI `/login zai-coding-plan-api-key`. Нужны оба файла входа CLI, копия personal-конфига и встроенный конфиг (`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE is required for login`). Другая версия ZCode без знакомых мест в бандле — понятная ошибка с версией. Ключ хранится в хранилище CLI с пометкой `manual` и перед запросом не меняется на токен, поэтому не истекает, пока его не отозвать; без OAuth-записей вход по ключу работает (проверено 2026-12-04). Ключ брать на странице «Personal Coding Plan» кабинета z.ai: ключи из «API Keys» с 16 октября только для обычного API с отдельной оплатой. Ключ в командную строку не передавать |
| Вход через браузер | ZCode открывает ссылку входа через `cmd /c start "" <ссылка>` без кавычек, `cmd` режет её на первом `&` — страница входа не работает. Поэтому `zcli login` передаёт ZCode `--no-browser` (тогда он печатает `Open this URL to sign in:` и ссылку) и открывает ссылку сам: `rundll32 url.dll,FileProtocolHandler <ссылка>` массивом аргументов, без оболочки (CEA-22). `zcli login zai` сохраняет только access-токен Z.ai и `zcodejwttoken`, refresh-токен отбрасывается. Перед каждым запуском CLI меняет токен Z.ai на рабочий (`POST /api/auth/z/login`); токен истёк или отозван — `project_token_login_failed`, обновить нечем. Срок жизни токена не измерен |
| Неверный ключ | По коду `zcode.cjs` 0.18.3: ответ 401/403 на запрос модели и коды z.ai 1006, 3007 — `reason: auth_failed`, сообщение `Provider authentication failed.` (в `turn.failed`, `error.attribution.reason`). Runner считает это, как и `project_token_login_failed`, причиной `login_required`. Живьём с неверным ключом не проверялось |
| Мёртвый вход Z.ai | Живьём 2026-12-04: при пустом хранилище входа ZCode молча берёт другого поставщика из личного `provider_config` (у пользователя — `deepseek/deepseek-flash` на платном ключе) и отвечает успешно. Проверка входа сверяет `providerId/modelId` из событий с запрошенной моделью: не та — CLI сразу останавливается, исход `login_required` («ZCode switched to …: the Z.ai login does not work»). В раунде то же видно как `model_mismatch`. Неверный ключ, вероятно, кончается так же; `auth_failed` — второй признак |
| Проверка входа | Команды проверки входа без модели у CLI нет. Runner проверяет вход коротким раундом (`login_live` в `doctor --agent glm`, проверка перед `submit`): около 20 тыс. входных токенов. Пройденную проверку `submit` помнит 45 мин и забывает при новом входе (сменился `credentials.json`), при `login_required` проверки и при раунде с `login_required` или `model_mismatch` |
| Встроенный конфиг | Файл в каталоге CLI устарел (revision 30, без GLM-5.4). Актуальные лежат по версиям приложения в `~/.zcode/v2/runtime/provider/<платформа>/<версия>/endpoint-<hash>/zcode-builtin.json`, брать наибольший `revision` (50) |
| Выбор модели на запуск | Копия personal-конфига с другим `defaultModelSelection` плюс `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` и `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` (обе или ни одной). Запуск ушёл на `new-provider-4/qwen3.7-plus`. Возобновлённая сессия сохраняет модель и без переменных |
| GLM в standalone | До входа CLI три попытки выбрать `account:zai-individual-coding-plan/GLM-5.4` давали fallback на `deepseek/deepseek-flash`. После входа с отдельным хранилищем проверено: исполнены `GLM-5.4` и `GLM-5.3-Flash`, в worktree создан файл с правилом из `AGENTS.md`, без commit |
| Параллельность | Две задачи в разных worktree одновременно отработали независимо |
| Окружение | При запуске из сессии ZCode наследуются 28 переменных `ZCODE_*`, `ZAI_*`, `CLAUDE_*`. Без них CLI работает так же |
| TUI | `zcode` без аргументов и `zcode tui` в этой поставке не работают: `Cannot find package '@zcode/tui'`. Пакет встроен только в SEA-сборку, здесь `node-bundle`. CLI — только headless, интерактивный интерфейс — desktop-приложение |
| Хранилище учётных данных | Standalone-CLI не открывает хранилище ОС: `@napi-rs/keyring` не разрешается из каталога CLI, `zcode login` отвечает `System credential storage is unavailable`. Файл учётных данных по умолчанию общий с приложением, `~/.zcode/v2/credentials.json`, записи вида `enc:v2:os:…` |
| Отдельное хранилище CLI | `ZCODE_CREDENTIALS_FILE` (абсолютный путь) и `ZCODE_CREDENTIAL_SECRET_FILE` (файл 32–4096 байт). С ними `login` проходит проверку хранилища и выдаёт ссылку авторизации. Обе переменные нужны при каждом запуске CLI |
| Расход | Пустой запуск стоит около 19,6 тыс. входных токенов |

Поведенческие пробы выполнены на `deepseek/deepseek-flash`, дважды на `new-provider-4/qwen3.7-plus` и после входа CLI на `GLM-5.4` и `GLM-5.3-Flash` тарифа `account:zai-individual-coding-plan`. Остальные модели тарифа не проверялись.

## Жизненный цикл

1. `submit` создаёт ветку `glm/<task_id>` и worktree от базового SHA, сохраняет снимок постановки, открывает раунд 1 и запускает worker. `task_id` возвращается сразу.
2. Worker запускает GLM с cwd равным корню worktree, пишет журнал, ждёт завершения процесса через ОС, сохраняет отчёт, снимок изменений и результаты проверок. Результат и событие уведомления записывает одной транзакцией, затем доставляет событие.
3. Оркестратор по уведомлению вызывает `result`: отчёт, изменения, stat, проверки. При необходимости запускает `verify`.
4. `accept` переводит ветку задачи на снимок раунда и удаляет worktree. `revise` открывает раунд N+1 в том же worktree с `--resume`. `abort` прекращает задачу, сохранив состояние.

## Контракт команд

Общие правила:

- `glm-task <команда> …`. stdout — один JSON-объект в UTF-8, stderr — диагностика для человека.
- Коды выхода: 0 — команда выполнена (не статус задачи), 2 — ошибка аргументов, 3 — конфликт предусловий (`busy`, `stale_round`, `max_rounds`), 4 — не найдено, 5 — только для `--wait`: раунд не завершён успешно, 1 — внутренняя ошибка. Ошибка: `{"ok":false,"error":{"code":"…","message":"…"}}`.
- Входные тексты — UTF-8, BOM и CRLF допускаются. Пути в ответах абсолютные.
- `task_id` задаёт оркестратор или runner: `T-<ГГГГММДД>-<6 hex>`, шаблон `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`. Идёт в имена ветки, ref и каталогов.
- Идентификатор запроса обязателен для `submit` и `revise` и уникален для задачи или раунда. Повтор возвращает существующую запись без запуска.
- Один активный раунд на задачу. Перед каждой командой runner сверяет состояние запущенных процессов.

`submit --repo <путь> --base <ref> --statement <файл> --request-id <id> [--task-id <id>] [--title <текст>] [--model <id[$уровень]>] [--timeout <сек>] [--max-rounds <N>] [--setup "<команда>"] [--verify "<команда>"]… [--disallow "<Инструменты>"] [--wait]`

- Проверяет входы и окружение, разрешает `--base` в SHA, создаёт ветку и worktree, копирует постановку в `statement.md`, открывает раунд 1.
- По умолчанию запускает worker отсоединённо и возвращается за секунды. `--wait` выполняет раунд в текущем процессе и возвращает то же, что `result`.
- `--setup` выполняется в worktree до первого запуска GLM, например `npm ci`: свежий worktree не содержит неотслеживаемых артефактов. `--verify` — команды приёмки, их runner выполняет в worktree после каждого раунда без участия модели.
- Ответ: `task_id`, `round`, `status`, `worktree`, `branch`, `base_sha`, `model`, `session_id` (null до первого события).
- Ошибка до запуска worker откатывает создание: worktree и ветка удаляются, задача получает `failed` с `reason=setup`.

`status <task_id> [--round <N>]` — состояние задачи и раунда, pid, время, пути к отчёту, diff и журналам, состояние уведомлений, подсказка `next_action`. Нужен для диагностики и после перезапуска оркестратора.

`result <task_id> [--round <N>] [--include patch]` — всё для решения: статус, код выхода, фактическая модель, `session_id`, отчёт структурированный и текст, проверки, stat, список изменённых файлов, расход токенов, предупреждения. Patch встроен только с `--include`. Журнал событий не встраивается: путь и счётчики.

`revise <task_id> --round <N> --request-id <id> --remarks <файл> [--new-session] [--reset] [--timeout <сек>]`

- `--round` — номер последнего завершённого раунда. Несовпадение даёт `stale_round`, идущий раунд — `busy`.
- По умолчанию тот же worktree и та же сессия. `--new-session` начинает новую сессию, передав постановку, stat накопленного diff и замечания. `--reset` возвращает worktree к базовому SHA (`git clean -fd` без `-x`) и влечёт `--new-session`.
- Превышение `max_rounds` даёт конфликт `max_rounds`.

`accept <task_id> [--round <N>] [--keep-worktree]` — раунд завершён, активных нет. Переводит `refs/heads/glm/<task_id>` на снимок раунда и удаляет worktree после проверки, что снимок сохранён в `refs/glm-orchestrator/<task_id>/r<N>`. Push и merge остаются за вызывающим workflow.

`abort <task_id> [--delete-branch]` — останавливает активный раунд, сохраняет снимок текущего состояния в `refs/glm-orchestrator/<task_id>/aborted`, удаляет worktree.

`cancel <task_id>` — убивает дерево процесса активного раунда. Раунд получает `cancelled`, снимок и уведомление, задача остаётся открытой для `revise`.

`verify <task_id> [--round <N>] [--cmd "<команда>"]…` — выполняет команды приёмки в worktree и дополняет `checks.verify` раунда. Без `--cmd` берёт команды задачи.

`models list` — модели из `models.json` и модель по умолчанию. `models probe <id>` — тривиальный запуск с выбранной моделью, возвращает запрошенную и фактическую (около 20 тыс. токенов). `models refresh` — перестраивает список по каталогу CLI (около 40 тыс. токенов) и предлагает сохранить его в `models.json`.

`doctor [--test-notify]` — версии Node, Git и zcode, пути к конфигам провайдеров, доступность каталога состояния. `--test-notify` отправляет пробное событие.

`list [--active|--all] [--repo <путь>]` — задачи и их состояния.

## Фоновый worker

Worker — процесс `glm-task worker --task <task_id> --round <N>`. Он живёт дольше команды оркестратора и его сессии. На один раунд:

1. Помечает раунд `running`, пишет pid и время старта.
2. Собирает окружение: наследует переменные процесса, удаляет `ZCODE_*`, `ZAI_*`, `CLAUDE_*` кроме `env_keep`, затем задаёт из конфига `ZCODE_CREDENTIALS_FILE` и `ZCODE_CREDENTIAL_SECRET_FILE` — без них CLI не расшифрует свой вход. При создании сессии добавляет пути к конфигам провайдеров. Список удалённых имён попадает в результат.
3. Собирает промпт из шаблона и файла. Длина до `max_inline_prompt_chars` — текст идёт значением `--prompt`, иначе файл копируется в каталог раунда и передаётся через `--attach` со служебной строкой.
4. Запускает `node <zcode.cjs>` массивом аргументов без shell, cwd равен корню worktree, stdin закрыт. stdout пишет в `events.jsonl` и разбирает построчно, stderr — в `stderr.log`.
5. По ходу выполнения: первый `sessionId` сразу сохраняет в раунд, фактическую модель сверяет с запрошенной, собирает отказы разрешений и записи файлов вне worktree, обновляет время последнего события.
6. Ждёт завершения через ОС. `timeout_sec` — лимит на раунд, `stall_timeout_sec` — лимит без событий (по умолчанию выключен: долгий тест тоже не выдаёт событий). При превышении убивает дерево процесса.
7. Разбирает итог: `response` из `result` идёт в `report.md`, последний блок ```json — в `report.json` с проверкой по схеме.
8. Снимает изменения и собирает diff, затем выполняет команды `verify`.
9. Одной транзакцией пишет `result.json`, статус раунда и событие уведомления, после чего доставляет событие.
10. Удаляет копию конфига провайдеров и временный индекс.

## Промпт и отчёт

- Первая строка промпта: `[glm-task:<task_id> r<N>] <заголовок>`. По `glm-task:<task_id>` сессия находится в списке сессий ZCode. Промпт не должен начинаться с `/`: по коду CLI команды `/help`, `/skill`, `/login`, `/logout` в `-p` перехватываются.
- Шаблон первого раунда: постановка; условия работы — оставаться в текущем worktree, следовать `AGENTS.md`, без commit, push и смены веток; запрет задавать вопросы, допущения фиксировать в отчёте; требование проверить критерии приёмки; схема отчёта.
- Шаблон доработки: только замечания и ожидаемый результат, постановка уже в истории сессии. Условия и схема те же, добавлено `remarks_addressed`.
- Отчёт — итоговое сообщение: краткий текст и ровно один блок ```json. runner берёт последний блок. Блок не найден или не прошёл схему — `report.json` пуст, в предупреждениях `report_format`. Текст отчёта сохраняется всегда.

~~~json
{
  "status": "done | partial | blocked",
  "summary": "что сделано",
  "changes": [{"path": "путь в репозитории", "kind": "added | modified | deleted", "note": "что изменено"}],
  "checks": [{"command": "команда", "result": "passed | failed | not_run", "note": "комментарий"}],
  "assumptions": ["допущение"],
  "open_questions": ["вопрос"],
  "remarks_addressed": [{"item": "замечание", "resolution": "как решено"}]
}
~~~

`remarks_addressed` обязателен только в раундах доработки. Успех процесса и приёмка работы различаются: код 0 и `resultType=success` означают лишь, что раунд закончился. Решение оркестратор принимает по `report.json`, diff и `verify`.

## Diff

- Снимок не трогает рабочее дерево и индекс worktree: временный индекс через `GIT_INDEX_FILE`, `read-tree HEAD`, `add -A`, `write-tree`, `commit-tree` с родителем HEAD worktree, `update-ref refs/glm-orchestrator/<task_id>/r<N>`. Неотслеживаемые файлы попадают в снимок, игнорируемые нет.
- На раунд: `diff.full.patch` (базовый SHA → снимок), `diff.round.patch` (предыдущий снимок или база → снимок), `diff.stat.txt`, `diff.check.txt`, `changed-files.json` со статусом, путём, числом добавленных и удалённых строк.
- Снимок делается при любом исходе, включая таймаут и отмену: частичные изменения нужны для доработки.
- Worktree хранится до приёмки. Удалять только после проверки, что снимок сохранён в ref.

## Модель

- `models.json`: модель по умолчанию и список `{id, title, reasoning_levels, default_level, enabled, tags}`, где `id` равен `providerId/modelId`. `--model` принимает `id` или `id$уровень`, без уровня берётся `default_level`. Модель вне списка или с `enabled: false` — ошибка аргументов. Нативной команды списка моделей у CLI нет.

~~~json
{
  "default": "account:zai-individual-coding-plan/GLM-5.4",
  "models": [
    {"id": "account:zai-individual-coding-plan/GLM-5.4", "title": "GLM-5.4", "reasoning_levels": ["low", "high", "max"], "default_level": "high", "enabled": true, "tags": ["glm"]},
    {"id": "account:zai-individual-coding-plan/GLM-5.3-Flash", "title": "GLM-5.3 Flash", "reasoning_levels": ["low", "high", "max"], "default_level": "high", "enabled": true, "tags": ["glm", "fast"]}
  ]
}
~~~

- Модель фиксируется в задаче при `submit` и подаётся при создании сессии: раунд 1 и `--new-session`. Смена модели на доработке в этой версии не поддерживается, сессия хранит выбор.
- Передача: runner читает personal-конфиг, пишет копию в каталог задачи с `config.defaultModelSelection = {providerId, modelId, options: {reasoningLevel}}` и задаёт `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` на копию. `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` должен указывать на актуальный встроенный конфиг: значение из окружения, иначе файл с наибольшим `revision` среди `~/.zcode/v2/runtime/provider/<платформа>/<версия>/endpoint-*/zcode-builtin.json`. Общий файл не меняется, поэтому параллельные задачи с разными моделями не мешают друг другу.
- Копия содержит ключи провайдеров: права только пользователю, удаление по завершении раунда, в результат и журналы её содержимое не попадает.
- runner сверяет фактическую модель по первым событиям (`providerId`, `modelId`). Несовпадение — немедленная остановка, `failed` с `reason=model_mismatch`, уведомление.
- Рабочий образец выбора модели — обёртка `zcli.cmd` и `zcli.mjs` в каталоге проекта: `zcli.cmd -m glm-5.3-flash -p "…"`, `zcli.cmd models`. Она читает тот же `models.json`, делает копию конфига в каталоге пользователя и удаляет её после запуска. Проверена на `GLM-5.4` и `GLM-5.3-Flash`; runner использует ту же схему.

## Запуск процесса

- CLI: `ZCODE_CLI_PATH`, затем разбор shim-а `zcode`, затем `<LOCALAPPDATA>\Programs\ZCode\resources\glm\zcode.cjs`. Запускать `node <zcode.cjs>` напрямую: npm-обёртка и shell в цепочке не участвуют. `doctor` сверяет версию, проверена 0.18.3.
- Аргументы передаются массивом. Ошибку spawn проверять: `ENAMETOOLONG` означает превышение лимита командной строки.
- stdin закрыт: CLI его не читает, наследованный дескриптор консоли мешает отсоединению.
- Worker не зависит от консоли, инструмента оркестратора и его сессии. Проверить в целевых харнессах, при необходимости запускать через системный планировщик. Если харнесс сам будит агента по завершении фоновой команды, допустим `submit --wait` внутри такой команды.
- Остановка — дерево процесса: Windows не завершает детей вместе с родителем.
- Режим разрешений `yolo` — для `-p` он по умолчанию. Остальные в headless дают отказы вместо вопросов. Ограничение инструментов — `--disallowed-tools`. Worktree изолирует файлы репозитория, но не машину: модель выполняет команды с правами пользователя.

## Уведомление

- Одно событие на исход раунда: `completed`, `failed`, `timeout`, `stalled`, `terminated`, `cancelled`. Запись в хранилище и результат раунда — одна транзакция. Копия события: `<state_root>\events\<event_id>.json`.

~~~json
{
  "schema": 1,
  "event_id": "uuid",
  "type": "round.finished",
  "task_id": "T-20261203-1a2b3c",
  "round": 1,
  "status": "completed",
  "reason": null,
  "model": "provider/model",
  "session_id": "sess_…",
  "snapshot_sha": "…",
  "result_path": "…\\r1\\result.json",
  "worktree": "…",
  "summary": "первые 600 символов отчёта",
  "changed_files": 3,
  "verify": {"passed": 2, "failed": 1},
  "duration_sec": 412,
  "attempts": 1
}
~~~

- Доставка хотя бы один раз: webhook (HTTP POST, таймаут 10 с) и/или команда из конфига с подстановкой `{event_path}`. Повторы через 5 с, 15 с, 60 с, 5 мин, 15 мин, затем статус `failed` и новая попытка при следующем вызове runner. `event_id` не меняется, оркестратор подавляет дубли по `task_id` и `round`.
- Событие содержит итог, поэтому `status` после уведомления не нужен. За подробностями вызывается `result`.
- Ошибка CLI, таймаут и остановка будят оркестратора тем же событием. Периодический опрос модели оркестратора не требуется.

## Состояние

- Хранилище — SQLite на машине (встроен в Node 22+ и Python; для PowerShell нужен модуль). Если реализация без SQLite — файлы JSON с атомарной записью через переименование. Требование одно: результат раунда и событие уведомления записываются атомарно, уникальность идентификатора запроса гарантирует хранилище.
- Таблицы: `tasks` (`task_id`, `request_id` уникален, репозиторий, базовый ref и SHA, ветка, worktree, модель, лимиты, состояние), `rounds` (`task_id`, номер, `request_id` уникален, состояние, `session_id`, pid, время, код выхода, `result_type`, причина, снимок), `notifications` (`event_id`, состояние, попытки, время следующей попытки, ошибка).
- Каталог состояния по умолчанию `%LOCALAPPDATA%\glm-orchestrator`, только для пользователя. В нём: хранилище, `events\`, `tasks\<task_id>\` с `task.json`, `statement.md` и каталогами `r<N>` (`prompt.md`, `events.jsonl`, `stderr.log`, `report.md`, `report.json`, `result.json`, файлы diff, `changed-files.json`, журналы `verify`).
- `config.json` и `models.json` лежат в каталоге skill. Путь к конфигу можно задать переменной `GLM_TASK_CONFIG`.
- Снимки промптов хранятся до приёмки — для полного воспроизведения.
- Worktrees по умолчанию `<родитель репозитория>\.glm-worktrees\<имя репозитория>\<task_id>`.
- `config.json`: пути к CLI и конфигам провайдеров, `state_root`, `worktrees_root`, модель и таймауты по умолчанию, `max_inline_prompt_chars` (30000), `env_keep`, параметры уведомления, каталог шаблонов.
- Вход CLI хранится отдельно от приложения: `ZCODE_CREDENTIALS_FILE` и `ZCODE_CREDENTIAL_SECRET_FILE` задаются в конфиге runner и передаются только дочернему процессу CLI. Глобально их не задавать: desktop-приложение унаследует их и станет искать учётные данные в файле CLI. Вход выполняется один раз по ключу Coding Plan: `plugin/tools/zcli/zcli.cmd login-key`, ключ вводится скрыто. Нет `~/.zcode/v2/runtime/provider` (приложение ZCode ни разу не запускалось) — сначала запустить приложение. Секрет потерян — вход повторяется. `doctor` проверяет, что оба файла существуют, а с `--agent glm` — что вход действует (короткий раунд).

## Сбои и восстановление

| Ситуация | Статус раунда |
|---|---|
| Код 0, `result` с `resultType=success` | `completed` |
| Код 0, иной `resultType` или нет `result` | `failed`, причина `resultType` или `no_result` |
| Код 1 | `failed`, `cli_error`, текст `Error:` из stderr |
| Код 129, 130, 143 | `terminated` |
| Лимит времени, лимит без событий | `timeout`, `stalled` |
| Модель не совпала | `failed`, `model_mismatch` |
| Ошибка spawn | `failed`, `spawn` |
| Процесс worker пропал | `failed`, `lost_process` |

- Сверка при каждом вызове: для раунда `running` проверяется, живы ли pid worker и CLI, с учётом времени создания процесса, чтобы не принять повторно занятый pid. Пропавший раунд получает `failed` с `lost_process`, доступными артефактами и `session_id` из журнала, событие уведомления ставится в очередь.
- До повторного запуска учитываются изменения, уже сделанные в worktree: снимок берётся с текущего состояния, `revise` продолжает сессию.
- Контекст сессии растёт с каждым раундом. `projection.contextUsed` попадает в результат, свыше 70 % окна runner предлагает `--new-session`.
- Фоновые процессы, запущенные моделью, могут пережить раунд и заблокировать удаление worktree. В этом случае `accept` возвращает `worktree_busy` и не удаляет ничего.

## Справочник команд

Значения переменных задаёт runner. Промпт всегда передаётся аргументом, stdin закрыт.

~~~
# Проверка окружения
node --version
node <zcode.cjs> --version
git --version

# Ветка и worktree на задачу
git -C $Repo rev-parse --verify $BaseRef
git -C $Repo worktree add -b glm/$TaskId $Worktree $BaseSha
git -C $Repo worktree list --porcelain

# Раунд 1: каталог задаёт --cwd, AGENTS.md GLM находит сам
node <zcode.cjs> -p $Prompt --cwd $Worktree --output-format stream-json --mode yolo
node <zcode.cjs> -p $Prompt --attach $StatementFile --cwd $Worktree --output-format stream-json

# Доработка в той же сессии
node <zcode.cjs> -p $Remarks --resume $SessionId --cwd $Worktree --output-format stream-json

# Ограничение инструментов
#   --disallowed-tools "WebSearch WebFetch"

# Снимок раунда: рабочее дерево и индекс worktree не меняются
#   переменная GIT_INDEX_FILE задаётся в окружении процесса
git -C $Worktree read-tree HEAD
git -C $Worktree add -A
git -C $Worktree write-tree
#   $WorktreeHead = git -C $Worktree rev-parse HEAD
git -C $Worktree commit-tree $Tree -p $WorktreeHead -m "glm-task $TaskId r$Round"
git -C $Worktree update-ref refs/glm-orchestrator/$TaskId/r$Round $Snapshot

# Diff и осмотр
git -C $Worktree diff --binary --no-color $BaseSha $Snapshot
git -C $Worktree diff --numstat $BaseSha $Snapshot
git -C $Worktree diff --stat $BaseSha $Snapshot
git -C $Worktree diff --check $BaseSha $Snapshot
git -C $Worktree status --porcelain=v1 -uall

# Остановка, приёмка, удаление
taskkill /PID $CliPid /T /F
git -C $Repo update-ref refs/heads/glm/$TaskId $Snapshot
git -C $Repo worktree remove --force $Worktree
~~~

Проверять код выхода каждого процесса. `git commit-tree` нуждается в имени и почте коммитера: брать `user.name` и `user.email` репозитория, при отсутствии задавать через `-c`.

## Приёмка первой версии

- Постановка и замечания — многострочные UTF-8 файлы с кириллицей, кавычками, `$`, `%` и переводами строк — доходят до модели без интерпретации оболочкой. Файл длиннее лимита уходит через `--attach`.
- GLM выполняет тестовое правило из `AGENTS.md`, о котором оркестратор не сообщает в постановке.
- Оркестратор получает уведомление об окончании и об ошибке без периодических запросов модели. После перезапуска оркестратора результат доступен по `task_id`.
- Доработка сохраняет worktree и сессию, обновляет отчёт и diff. Повтор запроса не запускает второй процесс.
- Сбой уведомления повторяет доставку без повторного запуска GLM.
- Две параллельные задачи в одном репозитории с разными моделями используют разные worktree и сессии, фактическая модель у каждой совпадает с запрошенной.
- Таймаут завершает дерево процесса, сохраняет частичный diff и уведомляет.
- Принудительное завершение worker во время раунда: следующий вызов runner помечает раунд `failed` с `lost_process` и сохраняет `session_id`, `revise` продолжает сессию.
- Запуск из сессии ZCode и из чистой консоли даёт одинаковый результат. Worker переживает завершение команды оркестратора.
- Снимок не меняет индекс и файлы worktree. `accept` переводит ветку на снимок и удаляет worktree, `result` и diff остаются доступны.

## Риски и открытые вопросы

- Доступность GLM подтверждена 2026-12-03 для `GLM-5.4` и `GLM-5.3-Flash` после отдельного входа CLI. Остальные модели тарифа и провайдеры с ключом (`zai-api`, `bigmodel-api`) не проверялись — их проверяет `models probe`. Задача без явной модели по-прежнему пойдёт на `deepseek/deepseek-flash`.
- Вход CLI нельзя выполнять поверх общего файла учётных данных приложения: CLI перезапишет записи приложения своим ключом, и приложение потеряет вход. Это вывод из кода, на практике не проверялся. Общий конфиг провайдеров вход CLI менял (`defaultModelSelection`, проверено) — `zcli` теперь даёт CLI временную копию в `~/.zcode/cli/run-<pid>-*` (только владельцу; удаляется при выходе и Ctrl+C, оставленную убитым `zcli` удаляет следующий запуск).
- runner опирается на недокументированное: `--output-format`, переменные окружения конфигов провайдеров, схема `defaultModelSelection`, состав событий. При смене версии CLI нужна понятная ошибка, а не тихий сбой.
- Не проверялись: режимы кроме `yolo`, автоматическое сжатие контекста при переполнении, поведение при обрыве сети в headless.
- Вход оркестратора в свою сессию из команды уведомления (`zcode -p --resume`, `codex exec resume`, `claude -p --resume`) на одновременный доступ не проверялся. В первой версии рассчитывать на webhook или фоновые команды харнесса.
- Протокол `zcode app-server` — собственный формат поверх stdio с методами `session/setModel` и `session/send`. Возможная замена CLI и буквальный stdin, но не документирован и вне первой версии.
- На GLM-5.4 проверены два сценария: тривиальный запуск и задача в worktree с `AGENTS.md`. Возобновление сессии, параллельность и таймауты на GLM не проверялись, входят в приёмку.
