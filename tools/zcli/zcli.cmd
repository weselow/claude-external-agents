@echo off
rem zcli - zcode CLI with its own credential store and optional per-run model selection.
rem   zcli -m glm-5.3-flash -p "..."     run on a model from models.json
rem   zcli models                        list models
rem   zcli login zai                     one-time standalone login
rem The credential variables are set inside zcli.mjs for the child process only. Never set them
rem globally: the desktop app would inherit them and look for credentials in the CLI file.
node "%~dp0zcli.mjs" %*
