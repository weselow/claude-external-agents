# CEA-19: честный исход раунда — blocked, пустой diff, отказ песочницы Codex

Сделано. Раунд `completed` с отчётом `status: blocked` получает предупреждение `executor_blocked`, раунд без
изменённых файлов (пустой `diff.round.patch`) — `no_changes`; их ставит worker (`workWarnings` в
`plugin/runner/lib/worker.mjs`) в `result.json`. `nextAction` (`plugin/runner/lib/commands/status.mjs`) берёт
предупреждения последнего раунда из его `result.json` (`roundWarnings`) и с любым из двух отвечает
`revise_or_abort` — в `status`, `result` и `list`. Модуль Codex строку отказа песочницы
(`helper_sandbox_lock_failed`, `setup refresh had errors`, `helper_unknown_error`, `Failed to write file`) в выводе
команды модели или в stderr превращает в `failed`/`sandbox_setup` с подсказкой `doctor`; прежнее предупреждение
`sandbox_broken` убрано. Обновлены `spec.md` (4.3, проверки 28 и 30, приложение А) и строка `next_action` в `SKILL.md`.

Почему так. Хранилище раундов не знает ни отчёта, ни diff, поэтому признак лежит в `warnings` раунда, а не в новой
колонке базы: схема не меняется. Пустота меряется по diff раунда, а не всей задачи: доработка, которая ничего не
сделала, — тоже повод не проверять.

Что проверять первым при поломке: нет `result.json` или он не читается — `roundWarnings` даёт пустой список, и
`next_action` остаётся `review`; ложный `sandbox_setup` — список строк `SANDBOX_FAILURES` в
`plugin/runner/adapters/codex.mjs` (подстрока «Failed to write file» в выводе тестов проекта тоже сработает).

Не тронуто: остановка CLI при первой строке отказа песочницы (раунд доходит до конца, исход ставит `finish`); GLM.

**Правки по проверке (раунд 1).** Отказ песочницы Codex теперь ищется узко: в выводе команды — только если команда не запустилась (не `completed` с кодом 0) и строка начинается с признака (`helper_…_error`/`helper_…_failed`, `setup refresh had errors`, `Failed to write file … .codex-tool-probe`); в stderr CLI — те же признаки в любом месте строки (у CLI бывают префиксы журнала). Модель, читающая codex.mjs, и журнал тестов со словами «Failed to write file» больше не валят раунд. На первом отказе модуль возвращает `stop: true`, и worker останавливает CLI (причина остаётся от модуля, в FORCED её нет). При `agents.codex.sandbox: read-only` модуль отдаёт `read_only: true` в плане запуска, и `no_changes` не ставится. Сломается — сначала смотреть, в каком поле и виде живой Codex пишет отказ (сейчас ожидается `aggregated_output` со `status: failed`, `exit_code: -1`).

**Правки по проверке (раунд 2).** Живой Codex пишет отказ песочницы в выводе команды с префиксом `Failed to create unified exec process: helper_…` — прежний якорь в начале строки его не ловил, и CLI не останавливался. Теперь этот префикс допустим, тестовые заготовки взяты из живых записей LIVE-CODEX-2/r1 и zap-13/r1. В stderr признак засчитывается только в начале строки (пробный файл после `Output:`) или в собственной строке маршрутизатора `ERROR codex_core::tools::router: error=exec_command failed: … Failed to create unified exec process: helper_…`: строки файла, которые stderr цитирует при неудачной `apply_patch`, больше не дают ложный `sandbox_setup`. Прогон модуля по живым `events.jsonl` и `stderr.log`: три отказа распознаются уже по потоку событий (с остановкой), zap-13d — `completed`. Сломается — сначала сверить вид строки в свежем `stderr.log` и `aggregated_output` с выражениями в codex.mjs.
