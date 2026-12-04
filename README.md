# claude-external-agents

Плагин для Claude Code. Даёт оркестратору (сессии Claude, которая раздаёт задачи)
один навык `agent-task`: поручить задачу стороннему агенту — Codex, GLM, потом
другим, — дождаться результата, проверить его и вернуть на доработку или принять.

## Установка

```bash
claude plugin marketplace add weselow/claude-external-agents
claude plugin install external-agents@claude-external-agents

# обновление
claude plugin marketplace update claude-external-agents
claude plugin update external-agents@claude-external-agents
```

После установки перезапусти Claude Code: навык появится как `external-agents:agent-task`.
Нужны Node 22+ и установленный CLI исполнителя с выполненным входом: `codex` для Codex, `zcode` для GLM.

Runner, навык и модули Codex и GLM есть; решения — [docs/decisions.md](docs/decisions.md), контракт команд — [plugin/docs/spec.md](plugin/docs/spec.md), исходный план — [docs/plan.md](docs/plan.md).

## Как это устроено

- **Один навык на всех исполнителей.** Оркестратор вызывает одну команду:
  `agent-task submit --agent codex|glm --model … --statement задача.md`.
  Чем запуск Codex отличается от запуска GLM, знает только runner.
- **Runner** — программа на Node: общая часть (задачи, раунды, worktree, снимки,
  diff, отчёт) и по модулю на исполнителя в `plugin/runner/adapters/`. Состояние (SQLite, журналы, снимки) лежит вне плагина и репозитория: `%LOCALAPPDATA%\agent-task`, меняется через `AGENT_TASK_STATE_DIR`.
- **Каждая задача — своя ветка и свой worktree** (вторая рабочая копия
  репозитория). Ветку и путь задаёт тот, кто ставит задачу.
- **Справка о моделях** — `plugin/docs/model-guide.md`, одна короткая страница «кому что
  поручать». Её читает навык при выборе исполнителя, поэтому она должна быть короткой.

## Папки

| Папка | Что там |
|---|---|
Пользователю ставится только папка `plugin/` (`"source": "./plugin"` в `.claude-plugin/marketplace.json`); всё остальное — для разработки.

| Папка | Что там |
|---|---|
| `.claude-plugin/` | `marketplace.json` — откуда ставить плагин: из `plugin/` |
| `plugin/.claude-plugin/` | `plugin.json` — описание плагина |
| `plugin/skills/agent-task/` | навык `SKILL.md` — всё, что читает оркестратор; в Claude Code — `external-agents:agent-task` |
| `plugin/runner/` | `agent-task.mjs` — вход runner; `lib/` — общая часть; `adapters/` — `codex`, `glm`, `common` (общее для модулей: окружение, проба CLI, длина командной строки), `interface` и `fake` (только для тестов) |
| `plugin/config/` | `config.json` — умолчания; `models.json` — модели по исполнителям |
| `plugin/templates/` | шаблоны промптов раунда и схема отчёта |
| `plugin/tools/zcli/` | готовая обёртка для zcode: свой вход и выбор модели на запуск |
| `plugin/docs/model-guide.md` | краткая справка: какой модели какие задачи |
| `plugin/docs/spec.md` | контракт команд runner — для разработчика |
| `test/` | тесты runner: `node --test "test/*.test.mjs"` |
| `docs/agents/` | техзадания: как запускать Codex и GLM (проверенные факты CLI) |
| `docs/notes/` | наши заметки: как модель справилась с реальной задачей |
| `docs/sources/` | исходные материалы для справки: архив оценок из 1c-oko и др. |
| `docs/decisions.md` | принятые решения и почему |
