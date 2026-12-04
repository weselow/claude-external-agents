# CEA-23: коммиты раундов на ветке задачи и accept --push --pr

Снимок раунда стал обычным коммитом на ветке задачи: `git.snapshot` с ключом `commit`
(сообщение, автор) после `update-ref` делает `reset --mixed`, если worktree на ветке задачи.
Сообщение — `summary` отчёта и строка `agent-task: <id> r<N>, <статус>`, автор —
`<agent>/<модель>`. Пустой раунд коммита не добавляет. Скрытые ref `refs/agent-task/<id>/r<N>`
оставлены: на них держатся проверки `accept` и `abort`. `head_moved` теперь знает коммиты
прошлых раундов (`heads`), иначе второй раунд и `abort` предупреждали бы зря.

`accept --push` отправляет ветку в `origin` без force, `--pr` включает `--push` и открывает PR
через `gh` (`lib/github.mjs`, программа — ключ конфига `gh_command`, в тестах — `test/fake-gh.mjs`).
Нет `origin` — `bad_args`, `gh` не запускается — новый код `gh_missing`; обе проверки до перевода
ветки. Push и PR идут до удаления worktree, так что после сбоя `accept` можно повторить; открытый
PR ветки берётся повторно. `accept --message` теперь сжимает раунды в один коммит на базе.

Ломается — смотреть первым: `snapshot` в `plugin/runner/lib/git.mjs` (on_branch, reset) и
`publish` в `plugin/runner/lib/commands/accept.mjs`.

Не тронуто: `revise --reset` по-прежнему `reset --hard` к базе — ветка возвращается к базе,
коммиты раундов остаются в скрытых ref. Слияния в runner нет и не будет.
