# 2026-12-03 — worker runner (CEA-10)

Сделан раунд целиком, кроме git: `runner/lib/worker.mjs` (worker в отсоединённом
процессе, heartbeat раз в 15 с, `--setup` в раунде 1, окружение без `CLAUDE*` и
префиксов модуля, промпт, запуск CLI массивом аргументов без оболочки, разбор stdout
построчно через модуль, `model_mismatch`, `timeout_sec` и `stall_timeout_sec`,
`--verify`, `report.md` / `report.json` / `report_format`, `result.json` атомарно,
статус и событие одной транзакцией, копия события в `events/`), сверка пропавших
раундов `reconcile` (из `result.json` или `lost_process`), `proc.mjs` (отсоединённый
запуск, время создания процесса, остановка дерева через `taskkill /T /F`),
`prompt.mjs` и шаблоны `templates/` со строгой схемой отчёта. Сверка подключена в
`cli.mjs`: перед всеми командами, кроме `worker`, `models` и `doctor`, и только если
база уже есть — `submit` по-прежнему ничего не создаёт до проверок. Для тестов —
модуль `fake` (строка в `ADAPTERS`) и `runner/test/fake-cli.mjs`.

Почему так: снимок и diff вызываются из `git.mjs` (CEA-9) через одну функцию
`takeSnapshot`; пока там заглушка, раунд всё равно завершается с предупреждением
`snapshot_failed`, а проверка частичного diff в тесте таймаута помечена todo и
оживёт сама после слияния CEA-9. Отмену (`cancel`, `abort`) worker не ведёт: тот, кто
отменяет, останавливает дерево CLI и сам ставит `cancelled`; worker видит конечный
статус в хранилище и пишет его в `result.json`. Замечания доработки worker берёт из
`r<N>/remarks.md` — их туда кладёт `revise` (CEA-11). Время создания CLI —
отметка сразу после `spawn`; сверка допускает 5 с расхождения, чужой процесс с тем же
pid не трогается.

При поломке первым проверять: `r<N>/runner.log` раунда (строки JSON на каждый
запуск процесса и команду git) и `stderr.log`. На Windows libuv кладёт CLI в
объект задания worker-а: убитый worker обычно уносит и CLI — в тесте проверки 13
это не ошибка. Если после слияния CEA-9 упадёт тест таймаута — сверить, что
`git.snapshot` и `git.writeDiffs` принимают объект из `takeSnapshot` и возвращают
sha и блок `diff`.

Не тронуто: `submit`, `revise`, `status`, `result` (CEA-11; им нужны `spawnWorker`,
`roundDir` и `result.json`), git (CEA-9), модули Codex и GLM, команда `cancel`.
