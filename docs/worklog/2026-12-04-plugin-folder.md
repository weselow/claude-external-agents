# CEA-16: пользователю ставится только plugin/

Раньше `marketplace.json` ставил весь репозиторий (`"source": "./"`), вместе с тестами,
`docs/sources`, заметками и CSV. Теперь всё, что нужно для работы, перенесено `git mv` в
`plugin/` (описание плагина, навык, runner без тестов, `config/`, `templates/`,
`docs/model-guide.md`, `docs/spec.md`, `tools/zcli/`), а `"source": "./plugin"`. Версия 0.2.0.
Тесты runner — в `test/` в корне, запуск `node --test "test/*.test.mjs"`; `helpers.mjs`
отдаёт `repoRoot` и `pluginRoot`. Модуль `fake` больше не знает пути к `fake-cli.mjs`:
без `agents.fake.script` он отказывает (тесты путь и так передавали). Подсказка входа
GLM называет абсолютный путь `zcli.cmd` внутри установленного плагина.
`skill.test.mjs` следит, чтобы в `plugin/` не попали тесты, `docs/sources` и CSV.

Сломалось — сначала: путь от `pluginRoot` в тестах, `source` в `marketplace.json`,
путь к `models.json` в `tools/model-quality/aa-query.mjs`.
Не тронуто: старые записи журнала, датированные заметки и `docs/plan.md` — история;
ссылки из `plugin/docs/` на `docs/` репозитория в установленном плагине не открываются.
