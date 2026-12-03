# CEA-13: исправления по живому прогону runner

Живой прогон CEA-7 (2026-12-04) нашёл пять мест, где runner молчал или говорил общими словами. Все пять закрыты;
модель в этой задаче не запускалась — только подменные CLI (`fake-codex.mjs`, `fake-zcode.mjs`) и один настоящий
`codex sandbox` без модели.

**Что сделано.**
- `list [--active|--all] [--repo]` — `runner/lib/commands/list.mjs`. Репозиторий берётся как у `submit` (`repoRoot`), задачи
  сравниваются по `samePath`; без каталога состояния ответ пустой и ничего не создаётся. Поля задачи — в разделе 4.8 spec.md.
  Пример `agent-task list --all` добавлен в SKILL.md, `skill.test.mjs` его выполняет.
- `config/models.json`: по умолчанию `gpt-6-sol` (проверен живым прогоном), добавлен `gpt-6.1-sol` (`verified: false`),
  `gpt-6.2-sol` выключен с полем `note`. Короткое имя `sol` перешло к `gpt-6-sol`.
- Причины сбоев: Codex `model_unavailable` (текст ошибки содержит `model_not_found` / `model_not_in_accessible_catalog`) и
  предупреждение `sandbox_broken` (`helper_sandbox_lock_failed` в выводе команды модели); zcode `login_required`
  (`project_token_login_failed` в stderr или в событии `turn.failed` / `error`).
- `doctor --agent codex`: проверка `sandbox_run` — `codex sandbox -- cmd /c exit 0` (только Windows). Настоящий прогон после
  починки каталога проходит.
- `runner/adapters/common.mjs` упомянут в README и `project-conventions.md`.

**Почему так.** Формы событий Codex и zcode с ошибками в живом прогоне не записаны, поэтому коды ищутся в тексте
события или в stderr, а не в конкретных полях. Чтобы слова в выводе инструмента или в речи модели не давали ложной
тревоги, ищем только в событиях сбоя (`error`, `turn.failed`), в выводе команды (не в её строке) и в stderr. Событие Codex,
назвавшее модель, не затирается следующим более бедным `turn.failed`.

**Что проверять первым при поломке.** Если `model_unavailable` или `login_required` не появляются на живом сбое —
открыть `events.jsonl` и `stderr.log` раунда и сверить, где стоит код: правка — в `failure()` (`codex.mjs`) или
`noteLogin()` / `finish()` (`glm.mjs`). Если `sandbox_broken` не приходит — посмотреть, в каком поле события
`command_execution` лежит вывод команды (сейчас читаются все строковые поля, кроме `command`).

**Осознанно не тронуто.** `doctor` по-прежнему не проверяет, что вход zcode ещё действует (нужен запрос к модели);
`models probe` и `models refresh` — заглушки. Проба песочницы вне Windows пропускается.
