# 2026-12-04 · CEA-14: worker переживает остановку фоновой команды

**Что сделано.** На Windows worker запускает служба WMI (`Win32_Process.Create` через
`powershell.exe -EncodedCommand`, данные — base64 от JSON на stdin): он не входит ни в дерево
процессов, ни в объект задания вызвавшей команды, поэтому остановка фоновой команды Claude Code
(TaskStop) его не задевает. Ключ `worker_launch`: `auto` (по умолчанию: `wmi` на Windows,
`spawn` на других ОС), `spawn`, `wmi`. Не сработал `wmi` при `auto` — запуск через `spawn`
с предупреждением `worker.launch_fallback` — только при явном отказе WMI (процесса нет); явный
`wmi` — ошибка, `submit` откатывается. Тайм-аут WMI (30 с) — не отказ: процесс мог быть создан,
второй worker не запускается, предупреждение `worker.launch_unconfirmed`, раунд остаётся `queued`
(worker сам подтвердит pid, иначе сверка по `created_at`). Ошибки PowerShell читаются в UTF-8. Код —
`runner/lib/proc.mjs` (`launchMethod`, `quoteWindowsArg`, `createViaWmi`), `spawnWorker` в
`runner/lib/worker.mjs`; тесты — `runner/test/worker-launch.test.mjs` и обёртка
`runner/test/kill-job.ps1` (объект задания с `KILL_ON_JOB_CLOSE`).

**Почему так.** Прогон с пробными процессами под TaskStop: отсоединённый потомок погиб, созданный
через WMI — жив. WMI сразу отдаёт pid (сверка не меняется), принимает окружение целиком
(`Win32_ProcessStartup.EnvironmentVariables` заменяет окружение пользователя — без `SystemRoot`
node не стартует, поэтому передаётся всё окружение вызова), прячет окно и ничего не оставляет в
системе. Планировщик задач отвергнут: нет pid, теряется окружение, видно окно, предел `/TR`.
`CREATE_BREAKAWAY_FROM_JOB` в Node недоступен и от `taskkill /T` не спасает. Подробности —
`docs/spec.md`, раздел 5.

**Что проверять первым при поломке.** Запись `worker.launched` в `runner.log` задачи: способ и
`duration_ms` (около секунды). `worker.launch_fallback` — WMI отказал, текст ошибки
PowerShell в `message`; `worker.launch_unconfirmed` — WMI не ответил, worker мог стартовать. Процесс стартует и сразу умирает — смотреть окружение: WMI не добавляет
переменных сверх переданных.

**Что осознанно не тронуто.** `doctor` не проверяет запуск через WMI. `docs/agents/glm.md`
(исходное техзадание) по-прежнему советует планировщик — это источник, не правится.
