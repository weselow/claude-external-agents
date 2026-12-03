# 2026-12-03 — команды раунда runner (CEA-11)

Сделаны `submit` целиком, `status`, `result`, `revise` и ожидание `--wait`
(`runner/lib/commands/`). `submit`: проверки входов (как было), повтор
`request_id` — ответ сразу, до git; затем запись задачи, синхронная часть
(`statement.md`, SHA базы, ветка и worktree через `git.prepareWorktree`, раунд 1,
`spawnWorker`) и ответ. Ошибка синхронной части откатывает свои ветку и worktree,
раунд (если открыт) — `failed/prepare`, задача — `failed/prepare`. `revise`:
хранилище открывает раунд со всеми условиями в одной транзакции (`stale_round`,
`busy`, `max_rounds`, `task_closed` и сессия для продолжения), затем
`r<N>/remarks.md`, `--reset` (`git.resetWorktree`), `--timeout`, worker.
Ожидание — опрос хранилища раз в 2 с со сверкой перед каждым опросом: умерший
worker кончает ожидание как `lost_process`, а не вешает его. `result` берёт статус
и поля раунда из хранилища, остальное — из `result.json`; раунд, закрытый
`abort` без worker, собирается из хранилища и файлов diff.

Попутно: R5 из CEA-9 — `accept` после `abort`, отменившего раунд и
остановленного `worktree_busy`, — `task_closed` с советом повторить `abort`.
R8 из CEA-10 — реестр модулей (`agents.mjs`) берёт `AGENT_TASK_TEST_ADAPTERS` из
переданного окружения (`ctx.env`), `process.env` — только по умолчанию для
вызовов без контекста.

Почему так: проверка «раунд без `session_id` — только `--new-session`» стоит в
`store.openRound`, а не в команде: так она идёт после `busy` и `stale_round` и
внутри той же транзакции. `--timeout` у `revise` пишется в задачу (в таблице
раундов нет своего предела) — действует и на следующие раунды, это записано в
spec.md 4.5. `status`, `result` и `revise` без базы состояния отвечают
`not_found` и ничего не создают.

При поломке первым проверять: `tasks/<id>/runner.log` (события `submitted`,
`submit.failed`, откат) и `r<N>/runner.log` (`revised`, затем записи worker).
Тесты сквозные (`runner/test/round-commands.test.mjs`): настоящий отсоединённый
worker и `fake-cli`; опрос ускорен `AGENT_TASK_TEST_POLL_MS`. Worker живёт в
каталоге состояния, поэтому тест перед удалением временной папки останавливает
его и ждёт конца; проверка «жив ли» с временем создания на Windows идёт через
PowerShell и стоит около секунды на процесс — ждать надо только своих.

Не тронуто: `cancel`, `verify`, `list`, `models probe/refresh` (по готовности),
модули Codex и GLM, доставка уведомлений версии 2. `accept` и `abort` на пустом
каталоге состояния по-прежнему создают базу.
