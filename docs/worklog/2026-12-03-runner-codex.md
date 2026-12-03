# 2026-12-03 — модуль Codex (CEA-12)

Сделан `runner/adapters/codex.mjs` по разделу 13 и приложению А `docs/spec.md`. Скрипт CLI ищется
по порядку: `CODEX_CLI_PATH` (нет файла — ошибка, без запасного пути), `codex.cmd` в PATH (из его
последней строки берётся путь к `codex.js`), `%APPDATA%\npm\node_modules\@openai\codex\bin\codex.js`.
Раунд 1 и новая сессия — `exec --json --sandbox … -m … -c model_reasoning_effort="…" --output-schema
templates/report.schema.json -o <r_dir>/last-message.txt -`, доработка — `exec --sandbox … resume --json …
-c sandbox_mode="…" … <session_id> -`; промпт только через stdin. `agents.codex.ignore_user_config: true`
добавляет `--ignore-user-config`. Песочница — только `workspace-write` или `read-only`; запрещённые ключи
проверяются на готовой строке запуска. Номер сессии — `thread_id` первого `thread.started`; расход — из
`turn.completed`; исходы — предварительная таблица приложения А (`terminated` модуль не выдаёт).
`doctor`: версия, `login status` (часть после « - », где мог бы быть обрывок ключа, отрезается),
настройка песочницы, файл схемы. В `config/models.json` — `gpt-6.2-sol` (по умолчанию, как в
`~/.codex/config.toml`) и `gpt-6-sol` (оценки в `docs/model-guide.md`), `verified: false`, уровни из
`~/.codex/models_cache.json`, усилие по умолчанию `high` (по `docs/model-guide.md`).

Почему так: тесты идут через подменный `runner/test/fake-codex.mjs` — он отвечает на `--version` и
`login status`, записывает аргументы, stdin и окружение, печатает события и пишет файл `-o`; общий
`fake-cli.mjs` не тронут, чтобы не мешать параллельной CEA-11. Номер сессии, начинающийся с «-»,
отвергается: CLI прочёл бы его как ключ (`--last` — чужая сессия).

При поломке первым проверять: `node runner/agent-task.mjs doctor --agent codex` (найден ли CLI и вход),
затем `events.jsonl` и `stderr.log` раунда — имена событий и полей приняты до живого прогона.

Не тронуто: живой запуск модели и ответы на вопросы 1–5 раздела 15 (CEA-7) — после него проверить имена
полей событий, коды выхода, событие `error` (сейчас любое такое событие роняет раунд в `turn_failed`,
даже если ход потом закончился) и сообщает ли Codex модель.
