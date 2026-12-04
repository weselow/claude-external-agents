@echo off
rem aa-query - our models (plugin/config/models.json, aa_slug) in the Artificial Analysis table.
rem   aa-query            table for every model and reasoning level
rem   aa-query --json     same as JSON; --csv <file> and --models <file> override the inputs
node "%~dp0aa-query.mjs" %*
