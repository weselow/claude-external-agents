# 2026-12-04 — навык agent-task (CEA-5)

Написан `skills/agent-task/SKILL.md` (около 5 тыс. знаков): как вызывать runner, выбор модели
(ссылка на `docs/model-guide.md`), постановка, `submit --wait` фоновой командой, `status` и
`result`, `revise`, `accept`, `abort`, коды выхода и `next_action`. Синтаксиса CLI исполнителей
в нём нет (решение 3), подробности — ссылкой на `docs/spec.md`, раздел 4.

Почему так: runner вызывается как `node "${CLAUDE_PLUGIN_ROOT}/runner/agent-task.mjs"`. Claude Code
подставляет `${CLAUDE_PLUGIN_ROOT}` прямо в текст навыка при загрузке, а в окружение команд Bash
эту переменную не передаёт; `node` с путём в кавычках одинаково работает в Git Bash и PowerShell,
обёртка `.cmd` пропускала бы аргументы через `cmd.exe`. Примеры написаны с конкретными именами
(`CEA-12`), а не заглушками, — чтобы их можно было выполнить как есть.

Плагин переименован в `external-agents` (`plugin.json` и запись в `marketplace.json`):
`claude plugin validate` отвергал имя `claude-external-agents` — имена на `claude-` заняты, и такой
плагин Claude Code не загружает, а значит, и навык не подключался. После переименования проверка
проходит и показывает навык `external-agents:agent-task`. Имя репозитория и самого marketplace не менялись.

Проверка — `runner/test/skill.test.mjs`: заголовок навыка, предел 6000 знаков, нет синтаксиса CLI
исполнителей, пути `${CLAUDE_PLUGIN_ROOT}/…` существуют, имя плагина не занято. Главное — каждый
пример `agent-task …` из навыка (в блоке кода или в строке) выполняется по порядку на временном
репозитории через модуль `fake`, `--agent glm|codex` заменяется на `fake` с моделями из настоящего
`config/models.json`; `accept` и `abort` закрывают задачу, поэтому каждый идёт своим прогоном.

При поломке первым проверять: упал прогон примеров — пример в `SKILL.md` разошёлся с ключами
`runner/lib/cli.mjs` или с `config/models.json` (модель из примера пропала).

Не тронуто: `config/models.json` и `templates/` — сверены с разделами 6 и 8 спецификации, полны;
раздел `glm` и модули исполнителей — задача CEA-4; `.claude/rules/project-conventions.md` ещё
называет `skills/agent-task/` пустым.
