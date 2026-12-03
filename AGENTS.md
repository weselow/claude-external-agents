# Agent Instructions

## Non-Interactive Shell Commands

**ALWAYS use non-interactive flags** with file operations to avoid hanging on confirmation prompts.

Shell commands like `cp`, `mv`, and `rm` may be aliased to include `-i` (interactive) mode on some systems, causing the agent to hang indefinitely waiting for y/n input.

**Use these forms instead:**
```bash
# Force overwrite without prompting
cp -f source dest           # NOT: cp source dest
mv -f source dest           # NOT: mv source dest
rm -f file                  # NOT: rm file

# For recursive operations
rm -rf directory            # NOT: rm -r directory
cp -rf source dest          # NOT: cp -r source dest
```

**Other commands that may prompt:**
- `scp` - use `-o BatchMode=yes` for non-interactive
- `ssh` - use `-o BatchMode=yes` to fail instead of prompting
- `apt-get` - use `-y` flag
- `brew` - use `HOMEBREW_NO_AUTO_UPDATE=1` env var

<!-- claude-protocol:agents-md:begin · управляемый блок · claude-protocol заменяет всё между
     этими двумя метками · свои заметки пишите вне их -->

## Указания для этого проекта — в CLAUDE.md

Проект настроен под Claude Code, и указания лежат в других файлах. Прежде чем
браться за работу, прочитай эти файлы и следуй им:

1. `CLAUDE.md` в корне проекта.
2. Все файлы `.md` в `.claude/rules/`. Файл с полем `paths:` в заголовке
   читай, когда трогаешь файлы под эти маски.
3. `.memory/MEMORY.md`, если он есть, — оглавление памяти проекта. Открывай
   записи из него, когда они подходят к задаче.
4. Пишешь код по задаче — ещё и `.claude/executor.md`.

Куда записывать память: по блоку «Память: куда записывать» в
`~/.claude/CLAUDE.md`, если такой блок там есть. Если нет — в `.memory/` этого
проекта.

Строка, которая начинается с `@`, в этих файлах — подключение файла в Claude
Code: прочитай названный файл сам.

Хуки (автоматические проверки) здесь не работают. В Claude Code они проверяют
отчёт о готовой задаче, не дают выполнить опасные команды и показывают открытые
задачи в начале сессии. В этом инструменте ничего этого нет, поэтому правила —
только просьба: соблюдай их сам.
В самом Claude Code этот блок можно пропустить: там уже работают хуки и `CLAUDE.md`.

<!-- claude-protocol:agents-md:end -->
