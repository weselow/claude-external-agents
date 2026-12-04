# Соглашения проекта

Проект — плагин Claude Code `external-agents`: runner на Node (`plugin/runner/`), навык
`agent-task` и обёртка zcode (`plugin/tools/zcli/`). Соглашения ниже взяты из
`plugin/tools/zcli/zcli.mjs`, `plugin/runner/` и `docs/decisions.md`; пополнять по мере
появления кода.

## Задачи
- Задачи ведутся в YouTrack, проект **CEA**. Beads в этом проекте не используется.

## Стек
- Node.js, модули ES (`.mjs`, `import` из `node:*`). На машине — Node 25.9.0;
  по решению — Node 22+ ради встроенного SQLite (`docs/decisions.md`, п. 2).
- Внешних библиотек нет, `package.json` нет — только встроенные модули Node.
- Обёртки запуска для Windows — `.cmd` рядом со скриптом (`node "%~dp0x.mjs" %*`).
- Плагин описан в `plugin/.claude-plugin/plugin.json`; `.claude-plugin/marketplace.json`
  в корне ставит пользователю только `plugin/` (`"source": "./plugin"`). В `plugin/` —
  только то, что нужно для работы: тесты, `docs/sources`, заметки и данные — снаружи.

## Устройство (см. `README.md`, `docs/decisions.md`)
- Один навык `agent-task` на всех исполнителей; оркестратор видит одну команду
  `agent-task submit|status|result|revise|accept|abort`.
- Runner — отдельная команда с JSON на входе и выходе: `plugin/runner/agent-task.mjs`
  (на Windows — `agent-task.cmd`), общая часть в `plugin/runner/lib/` (`commands/` — по
  файлу на команду), модуль на исполнителя в `plugin/runner/adapters/` (`codex`, `glm`,
  общее — `interface`; `fake` — только для тестов).
- Состояние runner — SQLite вне плагина: `%LOCALAPPDATA%\agent-task`
  (`AGENT_TASK_STATE_DIR`); настройки пользователя — `config.json` там же,
  умолчания — `plugin/config/config.json` (`docs/decisions.md`, п. 11, 16).
- Ветку и путь worktree задаёт вызывающий; свои имена — только если не передал.
- Синтаксис CLI исполнителей живёт в `docs/agents/*.md` и в контекст оркестратора
  не попадает: оркестратору — только `plugin/skills/agent-task/SKILL.md` (до 6000 знаков)
  и `plugin/docs/model-guide.md`. Полный контракт команд — `plugin/docs/spec.md`, для разработчика runner.

## Структура
```
.claude-plugin/     marketplace.json — ставит пользователю только plugin/
plugin/             то, что ставится пользователю:
  .claude-plugin/     plugin.json — описание плагина
  skills/agent-task/  SKILL.md — всё, что читает оркестратор
  runner/             agent-task.mjs и .cmd; lib/ — общая часть; adapters/ — codex, glm, common
                      (общее для модулей: окружение, проба CLI, длина командной строки),
                      interface, fake (только для тестов)
  config/             config.json (умолчания), models.json (модели по исполнителям)
  templates/          шаблоны промптов раунда, report.schema.json
  tools/zcli/         готовая обёртка zcode: zcli.mjs, zcli.cmd, models.json
  docs/spec.md        контракт команд runner — для разработчика runner
  docs/model-guide.md краткая справка «какой модели что поручать» (цель — 2–3 тыс. знаков)
test/               тесты runner и поддельные CLI (fake-cli, fake-codex, fake-zcode)
tools/model-quality/ данные Artificial Analysis: aa-extract, aa-query; свои тесты в test/
docs/agents/        техзадания: запуск Codex и GLM
docs/notes/         заметки о задачах, отданных моделям (ГГГГ-ММ-ДД-<исполнитель>-<модель>-<коротко>.md)
docs/sources/       исходные материалы (архив оценок 1c-oko и др.) — только читать
docs/decisions.md   принятые решения
docs/plan.md        исходный план эпика «agent-task, версия 1»
```
Состояние runner (SQLite, журналы, снимки) — вне репозитория и плагина, см. «Устройство».

## Приёмы из `plugin/tools/zcli/zcli.mjs`
- Имена файлов — kebab-case/строчные; функции — camelCase глаголом
  (`loadModels`, `newestBuiltin`); короткие стрелочные помощники (`fail`, `norm`).
- Дочерний процесс — `spawnSync(process.execPath, [script, ...args])` с массивом
  аргументов, без оболочки.
- Ошибка ввода — быстрый отказ: `fail(msg)` пишет `zcli: …` в stderr и выходит
  с кодом 2. Код выхода дочернего процесса передаётся наружу.
- Служебные сообщения — в stderr, данные — в stdout.
- Переменные окружения с учётными данными задаются только дочернему процессу,
  никогда глобально.
- Общие файлы настроек не меняются: правится временная копия в `os.tmpdir()`
  (права `0o600`), удаляется в `finally`.
- Комментарии в коде — по-английски, объясняют «почему». Это исключение из
  `communication-style.md`: русский — для чата, задач, документов и коммитов.
- Настройки моделей — JSON рядом со скриптом (`models.json`: `id`, `aliases`,
  `reasoning_levels`, `default_level`, `enabled`, `verified`; `note` — пометка, например почему модель выключена).

## Тесты
- Встроенный `node:test` и `node:assert/strict`, без сторонних библиотек.
  Запуск — `node --test "test/*.test.mjs"` (кавычки нужны: оболочка
  Windows сама шаблон не раскрывает). Тесты гоняют runner на поддельном
  исполнителе (`plugin/runner/adapters/fake.mjs`, `test/fake-cli.mjs` — путь к нему
  тесты передают в `agents.fake.script`), не на живых Codex и GLM.
- Новая правка — сначала тест, который падает без неё. `skill.test.mjs` проверяет
  `SKILL.md`: размер, ключи команд, что примеры запускаются как написаны.
- Тесты `aa-query` лежат отдельно, общий запуск их не берёт:
  `node --test "tools/model-quality/test/*.test.mjs"`.

## Нельзя
- Учётные данные и состояние в репозитории: `state/`, `*.secret`,
  `credentials.json`, `.env`, `.mcp.json` — в `.gitignore`.
- Внешние зависимости без нужды — пока проект обходится встроенными модулями Node.
- Подробности CLI исполнителей в `SKILL.md` — только в runner и `docs/agents/`.
- Раздувать `plugin/docs/model-guide.md` — подробности в `docs/notes/`.
- Класть в `plugin/` тесты, исходные материалы, заметки и таблицы данных — их проверяет `test/skill.test.mjs`.
