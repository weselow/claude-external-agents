# Соглашения проекта

Проект — заготовка плагина Claude Code. Рабочего кода почти нет: только
`tools/zcli/zcli.mjs` (121 строка). Остальное — техзадания и заметки.
Соглашения ниже взяты из этого файла и из `docs/decisions.md`; пополнять по мере
появления кода.

## Задачи
- Задачи ведутся в YouTrack, проект **CEA**. Beads в этом проекте не используется.

## Стек
- Node.js, модули ES (`.mjs`, `import` из `node:*`). На машине — Node 25.9.0;
  по решению — Node 22+ ради встроенного SQLite (`docs/decisions.md`, п. 2).
- Внешних библиотек нет, `package.json` нет — только встроенные модули Node.
- Обёртки запуска для Windows — `.cmd` рядом со скриптом (`node "%~dp0x.mjs" %*`).
- Плагин описан в `.claude-plugin/plugin.json` и `marketplace.json` (репозиторий
  сам себе источник плагина).

## Устройство (задумано, см. `README.md`, `docs/decisions.md`)
- Один навык `agent-task` на всех исполнителей; оркестратор видит одну команду
  `agent-task submit|status|result|revise|accept|abort`.
- Runner — отдельная команда с JSON на входе и выходе; общая часть + модуль на
  исполнителя в `runner/adapters/` (Codex, zcode/GLM).
- Состояние runner — SQLite вне плагина: `%LOCALAPPDATA%\agent-task`
  (`AGENT_TASK_STATE_DIR`); настройки пользователя — `config.json` там же,
  умолчания — `config/config.json` плагина (`docs/decisions.md`, п. 11, 16).
- Ветку и путь worktree задаёт вызывающий; свои имена — только если не передал.
- Синтаксис CLI исполнителей живёт в `docs/agents/*.md` и в контекст оркестратора
  не попадает: оркестратору — только `SKILL.md` и `docs/model-guide.md`.

## Структура
```
.claude-plugin/     описание плагина
skills/agent-task/  навык (пусто)
runner/adapters/    модули исполнителей (пусто)
config/             models.json по исполнителям (пусто)
templates/          шаблоны промптов, схема отчёта (пусто)
tools/zcli/         готовая обёртка zcode: zcli.mjs, zcli.cmd, models.json
docs/agents/        техзадания: запуск Codex и GLM
docs/model-guide.md краткая справка «какой модели что поручать» (цель — 2–3 тыс. знаков)
docs/notes/         заметки о задачах, отданных моделям (ГГГГ-ММ-ДД-<исполнитель>-<модель>-<коротко>.md)
docs/sources/       исходные материалы (архив оценок 1c-oko и др.) — только читать
docs/decisions.md   принятые решения
docs/plan.md        исходный план эпика «agent-task, версия 1»
```

## Приёмы из `tools/zcli/zcli.mjs`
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
  `reasoning_levels`, `default_level`, `enabled`, `verified`).

## Тесты
- Встроенный `node:test` и `node:assert/strict`, без сторонних библиотек.
  Запуск — `node --test`.
- Тестов пока нет. Первые — тесты на приёмку из техзаданий (`docs/agents/*.md`,
  раздел «Приёмка первой версии»).

## Нельзя
- Учётные данные и состояние в репозитории: `state/`, `*.secret`,
  `credentials.json`, `.env`, `.mcp.json` — в `.gitignore`.
- Внешние зависимости без нужды — пока проект обходится встроенными модулями Node.
- Подробности CLI исполнителей в `SKILL.md` — только в runner и `docs/agents/`.
- Раздувать `docs/model-guide.md` — подробности в `docs/notes/`.
