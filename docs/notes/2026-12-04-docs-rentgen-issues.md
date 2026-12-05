# Промпт разработчику плагина external-agents: сбои 2026-12-04 (проект docs-rentgen)

Ты разрабатываешь плагин external-agents (runner agent-task, навык agent-task, zcli). Ниже — четыре сбоя из живой работы на Windows 11, плагин 0.2.0, Codex CLI 0.160.0, zcli/ZCode 0.18.3. По каждому: что видели, причина (насколько установлена), что ждём от плагина. Разбери, воспроизведи, где можно, и предложи правки; для каждой — тест.

## 1. GLM: вход «слетел», а doctor здоров

- Видели: `agent-task doctor --agent glm` — healthy (glm: login — файлы credentials.json и credential.secret есть). Через минуту `submit` → раунд 1 падает за 30 с: `status: failed, reason: login_required`, `project_token_login_failed — the CLI login is not valid (the login files exist, but the token does not work)`. Накануне вход был рабочим; пользователь заново не выходил.
- Ждём: (а) выяснить, почему токен перестал работать — срок жизни, отсутствие обновления по refresh-токену, сброс при обновлении ZCode/провайдера (`zcode-builtin.json revision 52`); если токен можно обновлять сам — обновлять; (б) `doctor` проверяет токен живым запросом, а не наличием файлов; (в) `submit` проверяет вход до setup и сразу отвечает понятной ошибкой с командой входа, не тратя раунд.

## 2. zcli login: браузер открывает обрезанную ссылку

- Видели: `zcli.cmd login zai` открывает браузер, страница отвечает `{"detail":[{"type":"missing","loc":["query","response_type"]…"redirect_uri"…"state"…]}`. Ссылка «Fallback URL» в выводе целая; ручное открытие её — вход проходит.
- Причина (вероятно): ссылка передаётся в `cmd /c start` без кавычек, и `cmd` режет её на первом `&`.
- Ждём: открывать ссылку так, чтобы `&` не резались (`start "" "<url>"`, `rundll32 url.dll,FileProtocolHandler`, `explorer.exe "<url>"` или PowerShell `Start-Process`), тест на ссылку с несколькими параметрами. Заодно: из PowerShell команда в кавычках требует `& "…zcli.cmd" login zai` — показывать в подсказке форму под текущую оболочку.

## 3. Codex: песочница Windows не работает, если репозиторий не на системном диске

- Видели: репозиторий M:\repos\docs-rentgen (NTFS, отдельный том «Dev»; владелец папок — сам пользователь, права наследуются от корня тома: «Прошедшие проверку» — Modify, без WRITE_DAC явно). Рабочая копия от `bd worktree create` в M:\repos\docs-rentgen\.worktrees\bd-…, передана в `submit --worktree`. Все команды модели отклонены: `helper_unknown_error: setup refresh had errors`, запись файла — `Failed to write file …\.codex-tool-probe`. В ~/.codex/.sandbox/sandbox.<дата>.log: `write ACE grant failed on M:\…\bd-…: open ACL target for update (READ_CONTROL | WRITE_DAC): Отказано в доступе. (os error 5)` и `deny ACE failed on …\.git, …\.agents, …\.codex, M:\repos\docs-rentgen\.git\worktrees\bd-…`. По журналам за осень на M:\repos песочница не выдала себе запись ни разу (1c-oko, oak-grove — `SetNamedSecurityInfoW failed: 5`); на C: (профиль, C:\temp) — всегда.
- Вторая попытка: рабочая копия на C:, репозиторий на M: — write ACE прошёл, но deny ACE на M:\repos\docs-rentgen\.git\worktrees\<имя> снова отказ → тот же отказ всех команд. Третья: полный клон с GitHub на C: (`--repo C:\…\docs-rentgen-clone`) — песочница поднялась.
- Ждём: (а) `doctor --agent codex --repo <путь>` проверяет песочницу на папке задачи и её .git (сейчас `sandbox_run` зелёный, а в задаче не работает); (б) runner распознаёт `setup refresh had errors` в stderr и завершает раунд как `failed, reason: sandbox_setup` с подсказкой, а не `completed`; (в) выбор: runner сам делает клон на системном диске, когда репозиторий на томе, где песочница не может ставить ACE, и отдаёт обратно ветку; или ясная инструкция в навыке; (г) разобраться, почему владелец папки не получает WRITE_DAC — возможно, setup песочницы работает под другой учётной записью; если чинится одной командой (icacls для группы песочницы на корень репозитория) — дать её в doctor.

## 4. Раунд «completed» при полном отказе исполнителя

- Видели: в случае 3 раунд Codex `status: completed, exit_code: 0`, `next_action: review`, а в report.json `status: blocked`, `changes: []`. Проверки (`--verify`) зелёные — на нетронутом коде. Легко принять пустую работу за выполненную.
- Ждём: если report.status = blocked или diff пустой, `next_action` — `revise_or_abort` и предупреждение в `warnings`.

## Мелочь: противоречие «коммить» / «не коммить»

Codex записал допущение: «условие "не делай commit и push" в разделе "Условия работы" важнее требования коммита из постановки». Шаблон runner запрещает коммит, а наша постановка его просила. Описать в навыке: в постановке коммит не просить, снимок делает runner.
