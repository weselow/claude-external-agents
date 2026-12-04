# CEA-21: вход GLM по ключу Coding Plan и живая проверка входа

Что сделано. По коду `zcode.cjs` 0.18.3 выяснено: вход CLI (браузер и ключ) пишет `defaultModelSelection` в файл из
`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`, а без неё — в общий `~/.zcode/v2/provider_config.json` приложения. `zcli` теперь
всегда даёт CLI временную копию этого конфига вместе с самым свежим встроенным; новая команда `zcli login-key` открывает
окно ZCode для `/login zai-coding-plan-api-key` (ключ вводится скрыто) и при первом входе создаёт `credential.secret`.
Runner проверяет вход коротким раундом CLI (`plugin/runner/lib/login-check.mjs`) через функции самого модуля: в `submit`
до задачи и рабочей копии (`login_required`, код 3) и в `doctor --agent glm` (`login_live`). Подсказка входа — `login-key`.

Почему так. У CLI нет проверки входа без модели; раунд через `prepareLaunch`/`parseLine`/`finish` повторяет настоящий
запрос, а признак `login_required` уже умеет `finish`. Прочие сбои проверки `submit` не останавливают — их покажет раунд.

Что проверять первым при поломке. Подделка `test/fake-zcode.mjs` узнаёт проверку по началу промпта
`[agent-task:login-check]`: сменили `PROBE_PROMPT` — сменить и там. Долгая проверка — `AGENT_TASK_LOGIN_CHECK_TIMEOUT_MS`.

Осознанно не тронуто. Срок жизни токена браузерного входа не измерен (нужен вход пользователя). Живой прогон после ввода
ключа не выполнялся. `revise` вход не проверяет: раунд доработки сам вернёт `login_required`.
