# Сбои среды при первом живом прогоне (Codex, zcode)

Не про качество моделей — про то, что ломается до работы модели. Запуски 2026-12-04, CEA-7.

1. **Codex: модель из `~/.codex/config.toml` недоступна.** `gpt-6.2-sol` с аккаунтом ChatGPT → `model_not_found` (`model_not_in_accessible_catalog`). Доступные модели — в `~/.codex/models_cache.json` (visibility `list`). Runner отдал понятный `failed/turn_failed` с текстом ошибки за 18 с. Исправление — CEA-13.
2. **Codex: песочница Windows.** Каталог `~/.codex/.sandbox-bin` принадлежал группе «Администраторы» (создан в марте установкой с повышенными правами). CLI под пользователем не может сменить его права → `helper_sandbox_lock_failed … SetNamedSecurityInfoW … 5`, ни одна команда модели не запускается, запись файлов тоже. Воспроизводится и без runner (`codex exec`, `codex sandbox`). Исправлено переименованием каталога в `.sandbox-bin.admin-owned-backup`: CLI создал свой. Проверка без модели — `codex sandbox -- cmd /c exit 0` (в `doctor` — CEA-13).
3. **zcode: истёк вход CLI.** `project_token_login_failed` на первом запросе к модели, и через runner, и через `tools/zcli`. Файлы входа на месте, `doctor` их видит, но вход недействителен. Нужен повторный `tools/zcli/zcli.cmd login zai` (браузер). Понятная причина `login_required` — CEA-13. Живой прогон GLM — после входа.
